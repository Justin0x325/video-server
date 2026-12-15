// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs/promises');
const path = require('node:path');
const { readSeriesMetadata } = require('./service-metadata');
const { fetchAppEpisodeDetails } = require('./hongguo');
const { fetchEpisodeComments, fetchDanmaku } = require('./danmaku');
const { buildEpisodeComments, mergeEpisodeComments, buildDanmaku, loadEpisodePublic, readSidecar, writeSidecar, episodePartPath,
  episodePartDocument, validateEpisodeSidecar, splitEpisodeSidecar, discussionComplete } = require('./download-metadata');
const { downloadIdName, idEpisodeFilename } = require('./download-names');
const { artifactRecord, currentArtifact } = require('./artifact-files');
const { metadataParts, artifactKind } = require('./download-state');
const { probeDownloadedMedia } = require('./media-inspection');
const { managedRequestOperation, MAX_TIMER_MS } = require('./hongguo-request-scheduler');
const { RATE_LIMITED } = require('./request-signal');
const { safeErrorText } = require('./error-text');

const retryDelays = [30000, 120000, 300000];
const active = step => ['pending', 'running'].includes(step.status) || step.status === 'partial' && !!step.retryAt;

function episodeStatus(parts) {
  const steps = Object.values(parts);
  const pending = (parts.base.status === 'completed' ? steps : [parts.base]).filter(active);
  const retryAt = pending.length ? Math.min(...pending.map(step => step.retryAt || 0)) : 0;
  return { parts, retryAt, status: pending.length ? retryAt ? 'retry' : 'pending'
    : steps.every(step => step.status === 'completed') ? 'completed' : 'failed',
    error: steps.find(step => step.error)?.error };
}

function failureFor(error, attempts) {
  const continuing = error.code === RATE_LIMITED || error.continueCapture;
  attempts += Number(!continuing);
  const delay = retryDelays[attempts - 1];
  const retryAt = error.code === RATE_LIMITED ? error.retryAt
    : error.continueCapture ? Date.now() + 100 : error.retryable !== false && delay ? Date.now() + delay : 0;
  return { attempts, retryAt, error: safeErrorText(error.message || error) };
}

function createOutputMetadataWorker({ state, root, signal, isEnabled, log = console.warn }) {
  let work;
  let timer;
  const check = () => signal.throwIfAborted();

  function registered(row, input, part, file) {
    const record = artifactRecord(root, file, { seriesId: row.series, episodeId: row.episode,
      index: input.episode ? Number(input.episode.vid_index) : null, kind: artifactKind(part) });
    return { ...record, representation: 'split' };
  }

  async function publishSeries(row, { source, refresh }) {
    if (!refresh && currentArtifact(root, state.getArtifact(source, row.series, '', 'metadata'))) {
      state.saveMetadataWork(row, { status: 'completed' });
      return;
    }
    if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { retryable: false });
    const basename = downloadIdName(row.series);
    const directory = await outputDirectory(root, path.join(root, basename));
    const file = path.join(directory, basename + '_metadata.json');
    const snapshot = await readSidecar(file);
    if (snapshot.data && (snapshot.data.series_id !== row.series || snapshot.data.source !== source || snapshot.data.kind !== 'series'))
      throw Object.assign(new Error('剧目元数据文件归属不匹配'), { retryable: false });
    let document = state.metadataCheckpoint(row, 'document');
    if (!document) {
      document = await readSeriesMetadata({ source, seriesId: row.series, directory: state.outputPlan(row.batch, row.series)?.detail, refresh });
      state.metadataCheckpoint(row, 'document', document);
    }
    if (JSON.stringify(snapshot.data) !== JSON.stringify(document)) await writeSidecar(file, snapshot, document, check);
    state.saveMetadataWork(row, { status: 'completed' }, registered(row, {}, 'base', file));
  }

  async function publishEpisode(row, input, part) {
    const { source, episode, refresh } = input;
    const refreshPart = refresh && (!input.parts || input.parts.includes(part));
    const record = state.getArtifact(source, row.series, row.episode, 'metadata');
    const existing = part === 'base' ? record : state.getArtifact(source, row.series, row.episode, part);
    if (!refreshPart && currentArtifact(root, existing) && existing.representation === 'split') return [];

    const existingBase = currentArtifact(root, record);
    const namedVideo = idEpisodeFilename(episode.vid_index, row.episode);
    const baseFile = existingBase ? path.join(root, record.relative_path)
      : path.join(root, downloadIdName(row.series), namedVideo.replace(/\.mp4$/, '_metadata.json'));
    await outputDirectory(root, path.dirname(baseFile));
    const ids = { series_id: row.series, source, episode_id: row.episode, index: Number(episode.vid_index) };
    let base = await readSidecar(baseFile);
    validateEpisodeSidecar(base.data, ids, 'episode');
    const migrated = Boolean(base.data?.comments || base.data?.danmaku);
    base = await splitEpisodeSidecar(baseFile, base, check, ids);
    const filename = episodePartPath(baseFile, part);
    const snapshot = part === 'base' ? base : await readSidecar(filename);
    validateEpisodeSidecar(snapshot.data, ids, part === 'base' ? 'episode' : part);
    const compatible = part === 'base' ? snapshot.data?.public?.status === 'available'
      || (source !== 'hongguo' && snapshot.data?.public?.status === 'unavailable')
      : discussionComplete(part, snapshot.data?.[part]);
    if (refreshPart || !compatible) {
      if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { retryable: false });
      const checkpoint = (key, value) => state.metadataCheckpoint(row, key, value);
      const oldDocument = checkpoint('document');
      let doc;
      if (part === 'base') {
        const saved = checkpoint('base');
        doc = saved?.kind === 'episode' ? saved : null;
        if (!doc) {
          const request = { seriesId: row.series, vid: row.episode, signal, index: ids.index };
          const basic = oldDocument?.public || saved || (source === 'hongguo'
            ? await loadEpisodePublic(fetchAppEpisodeDetails, request) : { status: 'unavailable', reason: '来源仅提供分集目录' });
          if (source === 'hongguo' && basic.status !== 'available')
            throw Object.assign(new Error(basic.reason || '分集基础资料不可用'), { retryable: basic.status !== 'unavailable' });
          const media = state.getArtifact(source, row.series, row.episode, 'media');
          const video = currentArtifact(root, media) ? path.join(root, media.relative_path) : null;
          doc = { ...ids, kind: 'episode', schema_version: 2, title: episode.ep_title || episode.title || '',
            video: video ? path.basename(video) : namedVideo, quality: null, source_provider: null,
            media: video ? await probeDownloadedMedia(video).catch(() => null) : null,
            public: basic, fetched_at: new Date().toISOString() };
          checkpoint('base', doc);
        }
      } else {
        if (source !== 'hongguo')
          throw Object.assign(new Error('来源未提供完整的分集评论或弹幕'), { retryable: false });
        const data = discussionComplete(part, oldDocument?.[part]) ? oldDocument[part]
          : await captureDiscussion(row, part, base.data, snapshot.data?.[part], refreshPart, checkpoint);
        doc = episodePartDocument(base.data, part, data);
      }
      if (JSON.stringify(snapshot.data) !== JSON.stringify(doc)) await writeSidecar(filename, snapshot, doc, check);
    }
    const artifacts = [registered(row, input, part, filename)];
    if (part === 'base' && (migrated || record?.representation === 'legacy')) {
      for (const discussion of ['comments', 'danmaku']) {
        const file = episodePartPath(baseFile, discussion);
        const { data } = await readSidecar(file);
        if (discussionComplete(discussion, data?.[discussion])) artifacts.push(registered(row, input, discussion, file));
      }
    }
    return artifacts;
  }

  async function captureDiscussion(row, part, base, previous, refresh, checkpoint) {
    const resume = checkpoint(part) || (!refresh && state.previousMetadataCheckpoint(row, part));
    const partial = checkpoint(part + ':partial') || (!refresh && state.previousMetadataCheckpoint(row, part + ':partial'));
    const request = { seriesId: row.series, vid: row.episode, signal, resume, checkpoint: value => checkpoint(part, value) };
    let result, finished, data;
    if (part === 'comments') {
      result = resume?.stop_reason === 'source_end' ? resume : await fetchEpisodeComments(request);
      finished = result.success && result.stop_reason === 'source_end';
      data = mergeEpisodeComments(partial, buildEpisodeComments(result, row.episode));
    } else {
      // Without a verified duration, only an explicit upstream end can complete the timeline.
      const media = state.getArtifact(base.source, row.series, row.episode, 'media');
      let seconds = currentArtifact(root, media)
        ? (await probeDownloadedMedia(path.join(root, media.relative_path)).catch(() => null))?.duration_seconds : undefined;
      if (!(seconds > 0)) seconds = undefined;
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

  async function run(row) {
    const input = JSON.parse(row.payload);
    const scope = { operation: 'metadata', batchId: row.batch, signal };
    const parts = metadataParts(row);
    if (!parts) {
      try { await managedRequestOperation(scope, () => publishSeries(row, input)); }
      catch (error) {
        if (!signal.aborted) {
          const step = failureFor(error, row.attempts);
          state.saveMetadataWork(row, { ...step, status: step.retryAt ? 'retry' : 'failed' });
        }
      }
      return;
    }
    const part = parts.base.status === 'completed'
      ? Object.keys(parts).find(key => active(parts[key]) && !(parts[key].retryAt > Date.now())) : 'base';
    if (!part) return;
    const attempts = parts[part].attempts || 0;
    parts[part] = { status: 'running', attempts };
    state.saveMetadataWork(row, episodeStatus(parts));
    try {
      const artifacts = await managedRequestOperation({ ...scope, queue: part === 'base' ? 'metadata' : 'discussion' },
        () => publishEpisode(row, input, part));
      parts[part] = { status: 'completed' };
      state.saveMetadataWork(row, episodeStatus(parts), artifacts, part);
    } catch (error) {
      if (signal.aborted) return;
      const step = failureFor(error, attempts);
      const partial = part !== 'base' && (error.partial || state.metadataCheckpoint(row, part) || state.previousMetadataCheckpoint(row, part));
      parts[part] = { ...step, status: partial ? 'partial' : step.retryAt ? 'pending' : 'failed' };
      if (part === 'base' && !step.retryAt) {
        for (const key of Object.keys(parts).filter(key => key !== 'base' && active(parts[key])))
          parts[key] = { status: 'failed', error: '基础元数据不可用' };
      }
      state.saveMetadataWork(row, episodeStatus(parts));
    }
  }

  const wake = () => {
    clearTimeout(timer);
    if (work || signal.aborted) return;
    const [row] = state.metadataWork();
    if (!row) return;
    const delay = row.retry_at - Date.now();
    if (delay > 0) {
      timer = setTimeout(wake, Math.min(delay, MAX_TIMER_MS));
      return;
    }
    work = run(row).catch(error => log('元数据进度保存失败', safeErrorText(error?.message || error))).finally(() => {
      work = null;
      if (!signal.aborted) timer = setTimeout(wake, 100);
    });
  };
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return { wake, stop: () => work };
}

async function outputDirectory(root, directory) {
  await fs.mkdir(directory, { recursive: true });
  const relative = path.relative(root, directory);
  if (await fs.realpath(directory) !== path.join(await fs.realpath(root), relative))
    throw Object.assign(new Error('剧目目录含符号链接'), { retryable: false });
  return directory;
}

module.exports = { createOutputMetadataWorker };
