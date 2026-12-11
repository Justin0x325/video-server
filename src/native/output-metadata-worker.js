// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs/promises');
const path = require('node:path');
const { readSeriesMetadata } = require('./service-metadata');
const { fetchAppEpisodeDetails } = require('./hongguo');
const { fetchEpisodeComments, fetchDanmaku } = require('./danmaku');
const { buildEpisodeComments, buildDanmaku, loadEpisodePublic, readSidecar, writeSidecar } = require('./download-metadata');
const { downloadIdName, idEpisodeFilename } = require('./download-names');
const { artifactRecord, currentArtifact } = require('./artifact-files');
const { probeDownloadedMedia } = require('./media-inspection');
const { managedRequestOperation, MAX_TIMER_MS } = require('./hongguo-request-scheduler');
const { RATE_LIMITED } = require('./request-signal');
const { safeErrorText } = require('./error-text');

const retryDelays = [30000, 120000, 300000];
function resumable(message) {
  return Object.assign(new Error(message), { continueCapture: true });
}

async function buildEpisode(state, row, { source, episode }, root, signal) {
  if (source !== 'hongguo') throw Object.assign(new Error('当前来源未提供完整分集评论与弹幕'), { retryable: false });
  const request = { seriesId: row.series, vid: row.episode, signal };
  const checkpoint = (part, value) => state.metadataCheckpoint(row, part, value);
  let basic = checkpoint('base');
  if (!basic) {
    basic = await loadEpisodePublic(fetchAppEpisodeDetails, { ...request, index: episode.vid_index });
    if (basic.status !== 'available') {
      throw Object.assign(new Error(basic.reason || '分集基础资料不可用'), { retryable: basic.status !== 'unavailable' });
    }
    checkpoint('base', basic);
  }
  const commentResume = checkpoint('comments');
  const comments = commentResume?.stop_reason === 'source_end' ? commentResume
    : await fetchEpisodeComments({ ...request, resume: commentResume, checkpoint: data => checkpoint('comments', data) });
  if (comments.stop_reason === 'page_limit') throw resumable('评论采集等待续页');
  if (!comments.success || comments.stop_reason !== 'source_end') {
    throw new Error('评论未采全（' + comments.stop_reason + '）');
  }
  const video = state.getArtifact(source, row.series, row.episode, 'media');
  const media = currentArtifact(root, video)
    ? await probeDownloadedMedia(path.join(root, video.relative_path)).catch(() => null) : null;
  const danmakuResume = checkpoint('danmaku');
  const danmaku = danmakuResume?.success && ['source_end', 'timeline_end'].includes(danmakuResume.stop_reason)
    ? danmakuResume : await fetchDanmaku({ ...request, durationSeconds: media?.duration_seconds,
      resume: danmakuResume, checkpoint: data => checkpoint('danmaku', data) });
  if (danmaku.stop_reason === 'page_limit' && checkpoint('danmaku')?.nextMs > (danmakuResume?.nextMs || 0))
    throw resumable('弹幕采集等待续页');
  if (!danmaku.success || danmaku.truncated || !['source_end', 'timeline_end'].includes(danmaku.stop_reason)) {
    throw new Error('弹幕未采全（' + (danmaku.stop_reason || 'request_error') + '）');
  }
  return {
    kind: 'episode', schema_version: 2, series_id: row.series, source, episode_id: row.episode,
    index: episode.vid_index, title: episode.title || '',
    video: media ? path.basename(video.relative_path) : idEpisodeFilename(episode.vid_index, row.episode),
    quality: null, source_provider: null, media,
    public: basic, comments: buildEpisodeComments(comments, row.episode), danmaku: buildDanmaku(null, danmaku),
    fetched_at: new Date().toISOString(),
  };
}

function createOutputMetadataWorker({ state, root, signal, isEnabled, log = console.warn }) {
  let work;
  let timer;
  const run = async row => {
    const input = JSON.parse(row.payload);
    const { source, episode, refresh } = input;
    const existing = state.getArtifact(source, row.series, row.episode, 'metadata');
    if (!refresh && currentArtifact(root, existing)) {
      state.saveMetadataWork(row, { status: 'completed' });
      return;
    }
    if (!isEnabled(source)) throw Object.assign(new Error('此来源已关闭'), { retryable: false });
    const directory = path.join(root, downloadIdName(row.series));
    const filename = episode ? idEpisodeFilename(episode.vid_index, row.episode).replace(/\.mp4$/, '_metadata.json')
      : downloadIdName(row.series) + '_metadata.json';
    await fs.mkdir(directory, { recursive: true });
    if (await fs.realpath(directory) !== path.join(await fs.realpath(root), path.basename(directory)))
      throw Object.assign(new Error('剧目目录含符号链接'), { retryable: false });
    const file = path.join(directory, filename);
    const snapshot = await readSidecar(file);
    if (snapshot.data && (snapshot.data.series_id !== row.series || snapshot.data.source !== source
        || (episode ? snapshot.data.kind !== 'episode' || snapshot.data.episode_id !== row.episode : snapshot.data.kind !== 'series')))
      throw Object.assign(new Error('元数据文件归属不匹配'), { retryable: false });
    let document = state.metadataCheckpoint(row, 'document');
    if (!document) {
      document = episode ? await buildEpisode(state, row, input, root, signal)
        : await readSeriesMetadata({ source, seriesId: row.series, directory: state.outputPlan(row.batch, row.series)?.detail, refresh });
      state.metadataCheckpoint(row, 'document', document);
    }
    signal.throwIfAborted();
    if (JSON.stringify(snapshot.data) !== JSON.stringify(document)) await writeSidecar(file, snapshot, document, () => signal.throwIfAborted());
    const artifact = artifactRecord(root, file, { seriesId: row.series, episodeId: row.episode,
      index: episode ? Number(episode.vid_index) : null, kind: 'metadata' });
    state.saveMetadataWork(row, { status: 'completed' }, artifact);
  };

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
    work = managedRequestOperation({ operation: 'metadata', batchId: row.batch, signal }, () => run(row))
      .catch(error => {
        if (signal.aborted) return;
        const waiting = error.code === RATE_LIMITED || error.continueCapture;
        const attempts = row.attempts + Number(!waiting);
        const retryAt = error.code === RATE_LIMITED ? error.retryAt
          : error.continueCapture ? Date.now() + 100 : error.retryable === false ? null
            : retryDelays[attempts - 1] ? Date.now() + retryDelays[attempts - 1] : null;
        state.saveMetadataWork(row, { attempts, retryAt, status: retryAt ? 'retry' : 'failed',
          error: safeErrorText(error?.message || error) });
      }).catch(error => log('元数据进度保存失败', safeErrorText(error?.message || error))).finally(() => {
        work = null;
        if (!signal.aborted) timer = setTimeout(wake, 100);
      });
  };
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return { wake, stop: () => work };
}

module.exports = { createOutputMetadataWorker };
