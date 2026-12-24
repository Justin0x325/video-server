// SPDX-License-Identifier: GPL-3.0-only
const { isWebEpisodeToken } = require('./hongguo-episode-id');
const fs = require('node:fs/promises');
const { realpathSync, lstatSync, renameSync, unlinkSync } = require('node:fs');
const path = require('node:path');
const { readSeriesMetadata, readEpisodeMetadata } = require('./service-metadata');
const { fetchEpisodeComments, fetchDanmaku } = require('./danmaku');
const { buildEpisodeComments, mergeEpisodeComments, buildDanmaku, readSidecar, writeSidecar, episodePartPath,
  episodePartDocument, validateEpisodeSidecar, discussionComplete, metadataComplete, syncMetadataDirectory, legacyComments } = require('./download-metadata');
const { downloadIdName, idEpisodeFilename } = require('./download-names');
const { artifactFingerprint, sameArtifactFingerprint, checkMetadataSnapshot, relativeArtifactPath, artifactRecord, currentArtifact } = require('./artifact-files');
const { METADATA_PARTS, artifactKind } = require('./download-state');
const { probeDownloadedMedia } = require('./media-inspection');
const { managedRequestOperation, MAX_TIMER_MS } = require('./hongguo-request-scheduler');
const { RATE_LIMITED } = require('./request-signal');
const { fetchPublicDetails } = require('./public-details');
const { safeErrorText } = require('./error-text');

const retryDelays = [30000, 120000, 300000];
function failureFor(error, attempts) {
  const continuing = error.code === RATE_LIMITED || error.continueCapture;
  attempts += Number(!continuing);
  const delay = retryDelays[attempts - 1];
  const retryAt = error.code === RATE_LIMITED ? error.retryAt
    : error.continueCapture ? Date.now() + 100 : error.retryable !== false && delay ? Date.now() + delay : 0;
  if (error.continueCapture) return { attempts, retryAt };
  return { attempts, retryAt, errorCode: error.code, error: safeErrorText(error.message || error) };
}

function createOutputMetadataWorker({ state, root, signal, isEnabled, validateLegacy, onProgress, runUnproxied = callback => callback(), log = console.warn }) {
  const running = new Map();
  const storageRetry = new Map();
  // The first entry recovers committed receipts from SQLite using the same retry schedule.
  const publications = new Map([[null, { attempts: 0, retryAt: 0 }]]);
  let timer;
  let cleanupTimer;
  let cleanupRun;
  let cleanupStarted = false;
  const held = row => {
    const batch = state.getBatch(row.batch);
    return !batch || batch.paused || batch.cancelledAt;
  };

  function registered(row, input, part, file, collectedAt) {
    const record = artifactRecord(root, file, { seriesId: row.series, episodeId: row.episode,
      index: input.episode ? Number(input.episode.vid_index) : null, kind: artifactKind(part) });
    const receipt = state.metadataCheckpoint(row, part + ':publication');
    if (receipt?.relativePath === record.relativePath && !sameArtifactFingerprint(receipt, record))
      throw new Error('元数据成品发布后发生变化');
    return { ...record, collectedAt };
  }

  function publication(row, part, file, ready, collectedAt) {
    const relativePath = relativeArtifactPath(root, file);
    return (stat, temp, previous) => {
      const backup = previous && ready ? temp + '.previous' : null;
      state.metadataCheckpoint(row, part + ':publication', { relativePath, ...artifactFingerprint(stat), ready, collectedAt,
        temporary: relativeArtifactPath(root, temp),
        ...(backup && { backup: relativeArtifactPath(root, backup), previous: artifactFingerprint(previous) }) });
      return backup;
    };
  }

  async function finishPublication(receipt, committed) {
    if (!receipt?.temporary && !receipt?.backup) return;
    const file = path.join(root, receipt.relativePath);
    if (relativeArtifactPath(root, file) !== receipt.relativePath) throw new Error('元数据发布路径无效');
    guardPath(file, () => {})();
    const matches = (filename, fingerprint) => {
      const stat = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
      return stat?.isFile() && sameArtifactFingerprint(fingerprint, artifactFingerprint(stat));
    };
    const ownedPath = relative => {
      const filename = path.join(root, relative);
      if (path.dirname(file) !== path.dirname(filename) ||
          !/^\.hg-metadata-[a-f0-9-]+\.tmp(?:\.previous)?$/.test(path.basename(filename)))
        throw Object.assign(new Error('元数据暂存路径无效'), { retryable: false });
      return filename;
    };
    let changed = false;
    if (receipt.backup) {
      const backup = ownedPath(receipt.backup);
      if (matches(backup, receipt.previous)) {
        if (committed || matches(file, receipt.previous)) unlinkSync(backup);
        else if (matches(file, receipt)) renameSync(backup, file);
        else throw Object.assign(new Error('发布目标已被外部修改，已保留元数据备份'), { retryable: false });
        changed = true;
      }
    }
    if (receipt.temporary) {
      const temporary = ownedPath(receipt.temporary);
      if (matches(temporary, receipt)) {
        unlinkSync(temporary);
        changed = true;
      }
    }
    if (changed) await syncMetadataDirectory(file);
    return changed;
  }

  function queuePublication(row, part, receipt) {
    const key = JSON.stringify([row.batch, row.series, row.episode, part, receipt.temporary, receipt.backup]);
    if (!publications.has(key)) publications.set(key, { row, part, receipt, attempts: 0, retryAt: 0 });
  }

  async function cleanPublication(key, entry) {
    try {
      if (key === null) {
        for (const row of state.committedMetadataPublications()) queuePublication(row, row.part, JSON.parse(row.payload));
      } else {
        await finishPublication(entry.receipt, true);
        const current = state.metadataCheckpoint(entry.row, entry.part);
        if (current?.committed && current.temporary === entry.receipt.temporary && current.backup === entry.receipt.backup)
          state.clearMetadataCheckpoint(entry.row, entry.part);
      }
      publications.delete(key);
    } catch (error) {
      const delay = retryDelays[Math.min(entry.attempts, retryDelays.length - 1)];
      entry.attempts++;
      entry.retryAt = Date.now() + delay;
      log('元数据发布备份清理失败', safeErrorText(error.message));
    }
  }

  function wakeCleanup() {
    clearTimeout(cleanupTimer);
    if (signal.aborted || cleanupRun) return;
    let earliest = Infinity;
    const now = Date.now();
    for (const [key, entry] of publications) {
      if (entry.retryAt > now) {
        earliest = Math.min(earliest, entry.retryAt);
        continue;
      }
      cleanupRun = Promise.resolve().then(() => cleanPublication(key, entry)).finally(() => {
        cleanupRun = null;
        wakeCleanup();
      });
      return;
    }
    if (Number.isFinite(earliest)) cleanupTimer = setTimeout(wakeCleanup, Math.max(1, earliest - now));
  }

  function validateSnapshot(row, part, file, snapshot, record) {
    if (!snapshot.stat) return null;
    const relativePath = relativeArtifactPath(root, file);
    const receipt = state.metadataCheckpoint(row, part + ':publication');
    if (receipt?.relativePath === relativePath && sameArtifactFingerprint(receipt, artifactFingerprint(snapshot.stat))) return receipt;
    checkMetadataSnapshot(root, file, snapshot, record);
    return null;
  }

  function guardPath(file, check) {
    const directory = path.dirname(file);
    return () => {
      check();
      if (realpathSync(directory) !== path.join(realpathSync(root), path.relative(root, directory)))
        throw Object.assign(new Error('元数据目录已变化'), { retryable: false });
    };
  }

  async function publishSeries(row, input, check) {
    const { source } = input;
    const refresh = Boolean(row.refresh);
    const ready = state.checkedArtifact(root, source, row.series, '', 'metadata');
    if (ready && (!refresh || state.hasFreshUpdate(row.batch, ready))) return { artifacts: [] };
    const record = state.getArtifact(source, row.series, '', 'metadata');
    const basename = downloadIdName(row.series);
    const file = ['ready', 'invalid', 'partial'].includes(record?.status) ? path.join(root, record.relative_path)
      : path.join(input.directory || path.join(root, basename), input.seriesFilename || basename + '_metadata.json');
    relativeArtifactPath(root, file);
    await outputDirectory(root, path.dirname(file));
    const verify = guardPath(file, check);
    let snapshot = await readSidecar(file);
    if (snapshot.data !== null && (snapshot.data.series_id !== row.series || snapshot.data.source !== source || snapshot.data.kind !== 'series'))
      throw Object.assign(new Error('剧目元数据文件归属不匹配'), { code: 'FILE_CONFLICT', retryable: false });
    const receipt = validateSnapshot(row, 'base', file, snapshot, record);
    const expected = { source, series_id: row.series };
    if (receipt?.ready && metadataComplete(snapshot.data, expected, 'series'))
      return { artifacts: [registered(row, {}, 'base', file, receipt.collectedAt)] };
    if (await finishPublication(receipt || state.metadataCheckpoint(row, 'base:publication'), false))
      snapshot = await readSidecar(file);
    if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { code: 'SOURCE_UNAVAILABLE', retryable: false });
    let document = state.metadataCheckpoint(row, 'document');
    if (!metadataComplete(document, expected, 'series')) {
      document = await readSeriesMetadata({ source, seriesId: row.series, directory: input.detail || state.outputPlan(row.batch, row.series)?.detail,
        previousRelations: ready ? snapshot.data : null, refresh: refresh || !!record && !snapshot.data });
      state.metadataCheckpoint(row, 'document', document);
    }
    let collectedAt;
    if (refresh || !snapshot.stat || JSON.stringify(snapshot.data) !== JSON.stringify(document)) {
      collectedAt = new Date().toISOString();
      await writeSidecar(file, snapshot, document, verify, publication(row, 'base', file, true, collectedAt));
    }
    return { artifacts: [registered(row, {}, 'base', file, collectedAt)] };
  }

  async function publishEpisode(row, input, part, check, attemptSignal) {
    const { source, episode } = input;
    const refreshPart = Boolean(row.refresh);
    const type = artifactKind(part);
    const index = Number(episode.vid_index);
    const ready = state.checkedArtifact(root, source, row.series, row.episode, type, index);
    if (ready && (!refreshPart || state.hasFreshUpdate(row.batch, ready))) return { artifacts: [] };

    if (part !== 'base' && source !== 'hongguo') return { status: 'skipped', error: '来源未接入分集评论和弹幕' };
    if (part !== 'base' && isWebEpisodeToken(row.episode))
      return { status: 'skipped', error: '官网分集标识缺少评论和弹幕所需的数字 ID' };
    const kind = part === 'base' ? 'episode' : part;
    const namedVideo = idEpisodeFilename(episode.vid_index, row.episode);
    const baseRecord = state.getArtifact(source, row.series, row.episode, 'metadata');
    const record = part === 'base' ? baseRecord : state.getArtifact(source, row.series, row.episode, type);
    const baseFile = ['ready', 'invalid', 'partial'].includes(baseRecord?.status) && baseRecord.episode_index === index
      ? path.join(root, baseRecord.relative_path)
      : input.baseFile || path.join(input.directory || path.join(root, downloadIdName(row.series)), namedVideo.replace(/\.mp4$/, '_metadata.json'));
    const filename = ['ready', 'invalid', 'partial'].includes(record?.status) && record.episode_index === index
      ? path.join(root, record.relative_path) : episodePartPath(baseFile, part);
    relativeArtifactPath(root, filename);
    await outputDirectory(root, path.dirname(filename));
    const verify = guardPath(filename, check);
    const ids = { series_id: row.series, source, episode_id: row.episode, index };
    let snapshot = await readSidecar(filename);
    validateEpisodeSidecar(snapshot.data, ids, kind);
    const receipt = validateSnapshot(row, part, filename, snapshot, record);
    if (receipt?.ready && metadataComplete(snapshot.data, ids, kind))
      return { artifacts: [registered(row, input, part, filename, receipt.collectedAt)] };
    if (await finishPublication(receipt || state.metadataCheckpoint(row, part + ':publication'), false))
      snapshot = await readSidecar(filename);
    let collectedAt;
    const force = refreshPart || !!record && !snapshot.data;
    const savedPart = snapshot.data?.[part];
    const compatible = metadataComplete(snapshot.data, ids, kind);
    if (input.legacy && !refreshPart && !compatible && part !== 'base' && legacySettled(part, savedPart))
      return { status: savedPart.status === 'unavailable' ? 'skipped' : 'partial', error: savedPart.reason };
    let result = {};
    if (refreshPart || !compatible) {
      if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { code: 'SOURCE_UNAVAILABLE', retryable: false });
      const checkpoint = (key, value) => state.metadataCheckpoint(row, key, value);
      const oldDocument = checkpoint('document');
      let doc;
      if (part === 'base') {
        const saved = checkpoint('base');
        doc = metadataComplete(saved, ids, kind) ? saved : null;
        if (!doc) {
          const savedPublic = oldDocument?.public || saved;
          const basic = await readEpisodeMetadata({ source, seriesId: row.series, episodeId: row.episode,
            episode, signal: attemptSignal, force, basic: savedPublic?.status === 'available' ? savedPublic : undefined });
          if (source === 'hongguo' && basic.public.status !== 'available')
            throw Object.assign(new Error(basic.public.reason || '分集基础资料不可用'), { retryable: basic.public.status !== 'unavailable' });
          const media = state.getArtifact(source, row.series, row.episode, 'media');
          const video = currentArtifact(root, media) ? path.join(root, media.relative_path) : null;
          doc = { ...basic, video: video ? path.basename(video) : namedVideo,
            quality: input.quality || null, source_provider: input.sourceProvider || null,
            media: video ? await probeDownloadedMedia(video).catch(() => null) : null };
          checkpoint('base', doc);
        }
      } else {
        const data = !refreshPart && discussionComplete(part, oldDocument?.[part]) ? oldDocument[part]
          : await captureDiscussion(row, input, part, refreshPart ? null : savedPart, force, checkpoint, attemptSignal);
        if (!discussionComplete(part, data)) {
          result = { status: data.status === 'unavailable' ? 'skipped' : 'partial', error: data.reason || data.stop_reason };
        }
        doc = episodePartDocument({ ...ids, schema_version: 2 }, part, data);
      }
      if (!result.status && !metadataComplete(doc, ids, kind)) throw new Error('分集成果不完整');
      if ((!result.status || !compatible) && (refreshPart || JSON.stringify(snapshot.data) !== JSON.stringify(doc))) {
        collectedAt = result.status ? null : new Date().toISOString();
        await writeSidecar(filename, snapshot, doc, verify, publication(row, part, filename, !result.status, collectedAt));
      }
      if (result.status === 'partial' && !legacySettled(part, doc[part]))
        throw Object.assign(new Error(result.error || '分集讨论尚未采全'), { partial: true });
    }
    const artifacts = result.status ? [] : [registered(row, input, part, filename, collectedAt)];
    return { ...result, artifacts };
  }

  async function captureDiscussion(row, input, part, previous, force, checkpoint, signal) {
    const refresh = Boolean(row.refresh);
    const resume = checkpoint(part) || (!refresh && state.previousMetadataCheckpoint(row, part));
    const partial = checkpoint(part + ':partial') || (!refresh && state.previousMetadataCheckpoint(row, part + ':partial'));
    const request = { seriesId: row.series, vid: row.episode, signal, resume, checkpoint: value => checkpoint(part, value) };
    let result, finished, data;
    if (part === 'comments') {
      if (input.legacy) return legacyComments({ comments: fetchEpisodeComments, publicDetails: fetchPublicDetails },
        { ...request, episodeId: row.episode, episodeIndex: input.episode.vid_index, previous });
      result = resume?.stop_reason === 'source_end' ? resume : await fetchEpisodeComments(request);
      finished = result.success && result.stop_reason === 'source_end';
      const saved = discussionComplete('comments', previous) ? null : previous;
      data = mergeEpisodeComments(saved, mergeEpisodeComments(partial, buildEpisodeComments(result, row.episode)));
    } else {
      // Without a verified duration, only an explicit upstream end can complete the timeline.
      const media = state.getArtifact(input.source, row.series, row.episode, 'media');
      let seconds = currentArtifact(root, media)
        ? (await probeDownloadedMedia(path.join(root, media.relative_path)).catch(() => null))?.duration_seconds : undefined;
      if (!(seconds > 0)) seconds = undefined;
      if (input.legacy) {
        result = await fetchDanmaku({ seriesId: row.series, vid: row.episode, signal, durationSeconds: seconds, fresh: force || !!previous });
        return buildDanmaku(previous, result);
      }
      result = resume?.success && ['source_end', 'timeline_end'].includes(resume.stop_reason) ? resume
        : await fetchDanmaku({ ...request, durationSeconds: seconds });
      finished = result.success && !result.truncated && ['source_end', 'timeline_end'].includes(result.stop_reason);
      data = buildDanmaku(partial ? buildDanmaku(previous, { ...partial, success: true }) : previous, result);
    }
    if (finished) return data;
    if (data.items?.length) checkpoint(part + ':partial', data);
    const cursor = checkpoint(part);
    const continueCapture = result.stop_reason === 'page_limit' && (part === 'comments'
      ? (cursor?.pages?.length || 0) > (resume?.pages?.length || 0)
      : (cursor?.nextMs || 0) > (resume?.nextMs || 0));
    throw Object.assign(new Error(part + ' 未采全（' + result.stop_reason + '）'), {
      continueCapture,
      code: result.stop_reason === 'request_error' ? 'UPSTREAM_REQUEST_FAILED' : undefined,
      partial: continueCapture || !!(cursor?.pages?.length || cursor?.items?.length || data.items?.length)
        || ['no_cursor', 'empty_pages', 'cursor_stalled'].includes(result.stop_reason),
    });
  }

  function save(row, input, result, artifacts, finalizePublication) {
    const progress = state.saveMetadataPart(row, result, artifacts, finalizePublication);
    if (input.legacyTaskId && progress) {
      try { onProgress?.(row, input, progress); }
      catch (error) { log('旧任务进度同步失败', safeErrorText(error?.message || error)); }
    }
  }

  async function run(row, attemptSignal) {
    const input = JSON.parse(row.payload);
    const scope = { operation: 'metadata', batchId: row.batch, taskId: input.legacyTaskId, signal: attemptSignal };
    const check = () => {
      attemptSignal.throwIfAborted();
      if (held(row)) throw Object.assign(new Error('批次已暂停或取消'), { code: 'BATCH_HELD' });
      const skipped = input.legacyTaskId && validateLegacy?.(input);
      if (skipped) throw Object.assign(new Error(skipped), { code: 'LEGACY_SKIPPED' });
    };
    state.saveMetadataPart(row, { status: 'running', attempts: row.attempts });
    let result;
    const receipt = () => state.metadataCheckpoint(row, row.part + ':publication');
    try {
      check();
      result = await managedRequestOperation(scope, () => row.episode
        ? publishEpisode(row, input, row.part, check, attemptSignal) : publishSeries(row, input, check));
      check();
    } catch (error) {
      try {
        const pending = receipt();
        if (pending) {
          await finishPublication(pending, false);
          state.clearMetadataCheckpoint(row, row.part + ':publication');
        }
      }
      catch (rollbackError) {
        if (rollbackError.retryable !== false) throw rollbackError;
        error = rollbackError;
      }
      if (signal.aborted) return;
      if (error.code === 'LEGACY_SKIPPED') { save(row, input, { status: 'skipped', error: error.message }); return; }
      if (attemptSignal.aborted || error.code === 'BATCH_HELD') {
        state.saveMetadataPart(row, { status: 'pending', attempts: row.attempts });
        return;
      }
      const step = failureFor(error, row.attempts);
      const partial = row.part !== 'base' && (error.partial || state.metadataCheckpoint(row, row.part));
      save(row, input, { ...step, status: partial ? 'partial' : step.retryAt ? 'retry' : 'failed' });
      return;
    }
    const pending = receipt();
    try {
      save(row, input, { status: result.status || 'completed', attempts: row.attempts, error: result.error }, result.artifacts, !!pending);
    } catch (error) {
      // A failed SQLite transaction leaves the execution retryable and the old artifact intact.
      await finishPublication(pending, false);
      throw error;
    }
    if (pending) {
      queuePublication(row, row.part + ':publication', pending);
      wakeCleanup();
    }
  }

  const wake = () => {
    clearTimeout(timer);
    if (signal.aborted) return;
    if (!cleanupStarted) {
      cleanupStarted = true;
      wakeCleanup();
    }
    let earliest = Infinity;
    for (const part of METADATA_PARTS) {
      const current = running.get(part);
      if (current) {
        if (held(current.row)) current.controller.abort();
        continue;
      }
      const row = state.nextMetadataPart(part);
      if (!row) continue;
      const next = Math.max(row.retry_at, storageRetry.get(part) || 0);
      if (next > Date.now()) {
        earliest = Math.min(earliest, next);
        continue;
      }
      const controller = new AbortController();
      const attempt = AbortSignal.any([signal, controller.signal]);
      const promise = runUnproxied(() => run(row, attempt))
        .then(() => storageRetry.delete(part), error => {
          storageRetry.set(part, Date.now() + 1000);
          log('元数据进度保存失败', safeErrorText(error?.message || error));
        }).finally(() => {
          running.delete(part);
          if (!signal.aborted) wake();
        });
      running.set(part, { row, controller, promise });
    }
    if (Number.isFinite(earliest)) timer = setTimeout(wake, Math.min(MAX_TIMER_MS, Math.max(1, earliest - Date.now())));
  };
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    clearTimeout(cleanupTimer);
  }, { once: true });
  return { wake, stop: () => Promise.allSettled([cleanupRun, ...[...running.values()].map(entry => entry.promise)]) };
}

function legacySettled(part, data) {
  return data?.status === 'unavailable' || (part === 'comments'
    ? data?.status === 'available' : data?.status === 'partial' && ['page_limit', 'item_limit'].includes(data.stop_reason));
}

async function outputDirectory(root, directory) {
  const relative = path.relative(root, directory);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw Object.assign(new Error('剧目目录不在成品根目录内'), { retryable: false });
  await fs.mkdir(directory, { recursive: true });
  if (await fs.realpath(directory) !== path.join(await fs.realpath(root), relative))
    throw Object.assign(new Error('剧目目录含符号链接'), { retryable: false });
  return directory;
}

module.exports = { createOutputMetadataWorker };
