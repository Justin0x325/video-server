// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs/promises');
const path = require('node:path');
const { readSeriesMetadata } = require('./service-metadata');
const { fetchAppEpisodeDetails } = require('./hongguo');
const { fetchEpisodeComments, fetchDanmaku } = require('./danmaku');
const { buildEpisodeComments, mergeEpisodeComments, buildDanmaku, loadEpisodePublic, readSidecar, writeSidecar, episodePartPath,
  episodePartDocument, validateEpisodeSidecar, splitEpisodeSidecar, discussionComplete, legacyComments } = require('./download-metadata');
const { downloadIdName, idEpisodeFilename } = require('./download-names');
const { artifactRecord, currentArtifact } = require('./artifact-files');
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
  return { attempts, retryAt, error: safeErrorText(error.message || error) };
}

function createOutputMetadataWorker({ state, root, signal, isEnabled, validateLegacy, onProgress, runUnproxied = callback => callback(), log = console.warn }) {
  const running = new Map();
  const migrations = new Map();
  const storageRetry = new Map();
  let timer;
  const held = row => {
    const batch = state.getBatch(row.batch);
    return !batch || batch.paused || batch.cancelledAt;
  };

  function registered(row, input, part, file) {
    const record = artifactRecord(root, file, { seriesId: row.series, episodeId: row.episode,
      index: input.episode ? Number(input.episode.vid_index) : null, kind: artifactKind(part) });
    return { ...record, representation: 'split' };
  }

  async function publishSeries(row, input, check) {
    const { source, refresh } = input;
    if (!refresh && state.checkedArtifact(root, source, row.series, '', 'metadata')) return { artifacts: [] };
    if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { retryable: false });
    const basename = downloadIdName(row.series);
    const directory = await outputDirectory(root, input.directory || path.join(root, basename));
    const file = path.join(directory, input.seriesFilename || basename + '_metadata.json');
    const snapshot = await readSidecar(file);
    if (snapshot.data && (snapshot.data.series_id !== row.series || snapshot.data.source !== source || snapshot.data.kind !== 'series'))
      throw Object.assign(new Error('剧目元数据文件归属不匹配'), { retryable: false });
    let document = state.metadataCheckpoint(row, 'document');
    if (!document) {
      document = await readSeriesMetadata({ source, seriesId: row.series, directory: input.detail || state.outputPlan(row.batch, row.series)?.detail, refresh });
      state.metadataCheckpoint(row, 'document', document);
    }
    if (JSON.stringify(snapshot.data) !== JSON.stringify(document)) await writeSidecar(file, snapshot, document, check);
    return { artifacts: [registered(row, {}, 'base', file)] };
  }

  async function publishEpisode(row, input, part, check, attemptSignal) {
    const { source, episode, refresh } = input;
    const refreshPart = refresh && (!input.parts || input.parts.includes(part));
    const record = state.getArtifact(source, row.series, row.episode, 'metadata');
    const index = Number(episode.vid_index);
    if (!refreshPart && state.metadataArtifact(root, source, row.series, row.episode, artifactKind(part), index))
      return { artifacts: [] };

    if (part !== 'base' && source !== 'hongguo') return { status: 'skipped', error: '来源未接入分集评论和弹幕' };
    const namedVideo = idEpisodeFilename(episode.vid_index, row.episode);
    const baseFile = ['ready','invalid'].includes(record?.status) && record.episode_index === index ? path.join(root, record.relative_path)
      : input.baseFile || path.join(input.directory || path.join(root, downloadIdName(row.series)), namedVideo.replace(/\.mp4$/, '_metadata.json'));
    await outputDirectory(root, path.dirname(baseFile));
    const ids = { series_id: row.series, source, episode_id: row.episode, index };
    const readBase = async () => {
      const snapshot = await readSidecar(baseFile);
      validateEpisodeSidecar(snapshot.data, ids, 'episode');
      const migrated = Boolean(snapshot.data?.comments || snapshot.data?.danmaku);
      const base = await splitEpisodeSidecar(baseFile, snapshot, check, ids);
      if (migrated || record?.representation === 'legacy') {
        const valid = [];
        if ((base.data?.public?.status === 'available' || source !== 'hongguo' && base.data?.public?.status === 'unavailable')
          && !state.checkedArtifact(root, source, row.series, row.episode, 'metadata', index))
          valid.push(registered(row, input, 'base', baseFile));
        for (const discussion of ['comments', 'danmaku']) {
          const file = episodePartPath(baseFile, discussion);
          const { data } = await readSidecar(file);
          validateEpisodeSidecar(data, ids, discussion);
          if (discussionComplete(discussion, data?.[discussion])
            && !state.checkedArtifact(root, source, row.series, row.episode, discussion, index)) valid.push(registered(row, input, discussion, file));
        }
        if (valid.length) state.registerArtifacts(valid);
      }
      return base;
    };
    let preparing = migrations.get(baseFile);
    if (!preparing) {
      preparing = readBase().finally(() => migrations.delete(baseFile));
      migrations.set(baseFile, preparing);
    }
    const base = await preparing;
    const filename = episodePartPath(baseFile, part);
    const snapshot = part === 'base' ? base : await readSidecar(filename);
    validateEpisodeSidecar(snapshot.data, ids, part === 'base' ? 'episode' : part);
    const savedPart = snapshot.data?.[part];
    const baseAvailable = snapshot.data?.public?.status === 'available' ||
      (source !== 'hongguo' && snapshot.data?.public?.status === 'unavailable');
    const compatible = part === 'base' ? baseAvailable : discussionComplete(part, savedPart);
    if (input.legacy && !refreshPart && !compatible && part !== 'base' && legacySettled(part, savedPart))
      return { status: savedPart.status === 'unavailable' ? 'skipped' : 'partial', error: savedPart.reason };
    let result = {};
    if (refreshPart || !compatible) {
      if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { retryable: false });
      const checkpoint = (key, value) => state.metadataCheckpoint(row, key, value);
      const oldDocument = checkpoint('document');
      let doc;
      if (part === 'base') {
        const saved = checkpoint('base');
        doc = saved?.kind === 'episode' ? saved : null;
        if (!doc) {
          const request = { seriesId: row.series, vid: row.episode, signal: attemptSignal, index: ids.index };
          const basic = oldDocument?.public || saved || (source === 'hongguo'
            ? await loadEpisodePublic(fetchAppEpisodeDetails, request) : { status: 'unavailable', reason: '来源仅提供分集目录' });
          if (source === 'hongguo' && basic.status !== 'available')
            throw Object.assign(new Error(basic.reason || '分集基础资料不可用'), { retryable: basic.status !== 'unavailable' });
          const media = state.getArtifact(source, row.series, row.episode, 'media');
          const video = currentArtifact(root, media) ? path.join(root, media.relative_path) : null;
          doc = { ...ids, kind: 'episode', schema_version: 2, title: episode.ep_title || episode.title || '',
            video: video ? path.basename(video) : namedVideo, quality: input.quality || null, source_provider: input.sourceProvider || null,
            media: video ? await probeDownloadedMedia(video).catch(() => null) : null,
            public: basic, fetched_at: new Date().toISOString() };
          checkpoint('base', doc);
        }
      } else {
        const data = discussionComplete(part, oldDocument?.[part]) ? oldDocument[part]
          : await captureDiscussion(row, input, part, savedPart, refreshPart, checkpoint, attemptSignal);
        if (!discussionComplete(part, data)) {
          result = { status: data.status === 'unavailable' ? 'skipped' : 'partial', error: data.reason || data.stop_reason };
        }
        doc = episodePartDocument({ ...ids, schema_version: 2 }, part, data);
      }
      if ((!result.status || !compatible) && JSON.stringify(snapshot.data) !== JSON.stringify(doc))
        await writeSidecar(filename, snapshot, doc, check);
      if (result.status === 'partial' && !legacySettled(part, doc[part]))
        throw Object.assign(new Error(result.error || '分集讨论尚未采全'), { partial: true });
    }
    const artifacts = result.status ? [] : [registered(row, input, part, filename)];
    return { ...result, artifacts };
  }

  async function captureDiscussion(row, input, part, previous, refresh, checkpoint, signal) {
    const resume = checkpoint(part) || (!refresh && state.previousMetadataCheckpoint(row, part));
    const partial = checkpoint(part + ':partial') || (!refresh && state.previousMetadataCheckpoint(row, part + ':partial'));
    const request = { seriesId: row.series, vid: row.episode, signal, resume, checkpoint: value => checkpoint(part, value) };
    let result, finished, data;
    if (part === 'comments') {
      if (input.legacy) return legacyComments({ comments: fetchEpisodeComments, publicDetails: fetchPublicDetails },
        { ...request, episodeId: row.episode, episodeIndex: input.episode.vid_index, previous });
      result = resume?.stop_reason === 'source_end' ? resume : await fetchEpisodeComments(request);
      finished = result.success && result.stop_reason === 'source_end';
      data = mergeEpisodeComments(partial, buildEpisodeComments(result, row.episode));
    } else {
      // Without a verified duration, only an explicit upstream end can complete the timeline.
      const media = state.getArtifact(input.source, row.series, row.episode, 'media');
      let seconds = currentArtifact(root, media)
        ? (await probeDownloadedMedia(path.join(root, media.relative_path)).catch(() => null))?.duration_seconds : undefined;
      if (!(seconds > 0)) seconds = undefined;
      if (input.legacy) {
        result = await fetchDanmaku({ seriesId: row.series, vid: row.episode, signal, durationSeconds: seconds, fresh: !!previous });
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
      partial: continueCapture || !!(cursor?.pages?.length || cursor?.items?.length || data.items?.length)
        || ['no_cursor', 'empty_pages', 'cursor_stalled'].includes(result.stop_reason),
    });
  }

  function save(row, input, result, artifacts) {
    const progress = state.saveMetadataPart(row, result, artifacts);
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
    try {
      check();
      const result = await managedRequestOperation(scope, () => row.episode
        ? publishEpisode(row, input, row.part, check, attemptSignal) : publishSeries(row, input, check));
      check();
      save(row, input, { status: result.status || 'completed', attempts: row.attempts, error: result.error }, result.artifacts);
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'LEGACY_SKIPPED') { save(row, input, { status: 'skipped', error: error.message }); return; }
      if (attemptSignal.aborted || error.code === 'BATCH_HELD') {
        state.saveMetadataPart(row, { status: 'pending', attempts: row.attempts });
        return;
      }
      const step = failureFor(error, row.attempts);
      const partial = row.part !== 'base' && (error.partial || state.metadataCheckpoint(row, row.part));
      save(row, input, { ...step, status: partial ? 'partial' : step.retryAt ? 'retry' : 'failed' });
    }
  }

  const wake = () => {
    clearTimeout(timer);
    if (signal.aborted) return;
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
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return { wake, stop: () => Promise.allSettled([...running.values()].map(entry => entry.promise)) };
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
