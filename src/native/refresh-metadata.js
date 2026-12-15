// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const axios = require('axios');
const { createNodeDownloadPlatform } = require('./node-download-platform');
const { DOWNLOAD_STATE_FILE, openDownloadState, readDownloadSnapshot } = require('./download-state');
const { readFileIdentity, fileIdentityStillSameObject, legacyFileMatches } = require('./file-identity');
const { pathConflicts } = require('./download-task-view');
const { createProxyConfig } = require('./proxy-config');
const { safeErrorText } = require('./error-text');
const { createRequestScheduler, installRequestScheduler, requestSettings, managedRequestOperation, RATE_LIMITED }
  = require('./hongguo-request-scheduler');
const { artifactKind } = require('./download-state');
const { isIdNamedEpisode } = require('./download-names');
const { requestTime } = require('./request-signal');
const { artifactRecord, checkMetadataSnapshot, currentArtifact, episodeArtifacts } = require('./artifact-files');

const repo = path.resolve(__dirname, '../..');
const availableSources = new Set(['hongguo', 'xifan', 'hema']);
const sourceOf = id => /^\d{6,30}$/.test(id) ? 'hongguo' : id.split(':', 1)[0];

function loadSettings(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'data.json'), 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('资料目录中的 data.json 格式无效');
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

function completedFiles(tasks, root, selectedId) {
  const conflicts = pathConflicts(tasks);
  const candidates = [];
  let skipped = 0;
  for (const task of tasks) {
    const episode = task.hongguoInfo;
    const seriesId = String(episode?.series_id || '');
    if (task.status !== 'completed' || seriesId !== selectedId) continue;
    try {
      if (!seriesId || !episode.vid || !path.isAbsolute(task.savePath) || !/\.mp4$/i.test(task.savePath)
          || task.pathConflict || conflicts.get(task.savePath)?.has(task)) throw new Error();
      const original = task.savePath;
      if (!fs.lstatSync(original).isFile()) throw new Error();
      const savePath = fs.realpathSync(original);
      const relative = path.relative(root, savePath);
      if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error();
      if (!(task.fileIdentity ? fileIdentityStillSameObject(task.fileIdentity, savePath) : legacyFileMatches(task, savePath))) throw new Error();
      const identity = task.fileIdentity?.contentHash ? task.fileIdentity : readFileIdentity(savePath);
      if (Number(identity.size) <= 100 * 1024) throw new Error();
      candidates.push({ ...task, savePath, original, identity, seriesId });
    } catch (_) { skipped++; }
  }
  const aliasConflicts = pathConflicts(candidates);
  const unique = new Map();
  for (const task of candidates) {
    if (aliasConflicts.has(task.savePath)) skipped++;
    else if (!unique.has(task.savePath)) unique.set(task.savePath, task);
  }
  return { files: [...unique.values()], skipped };
}

function updatedSeries(previous, detail, total) {
  if (detail.episodes.length >= total) return { ...previous, ...detail, total };
  const indices = new Set(detail.episodes.map(item => Number(item.vid_index)));
  const ids = new Set(detail.episodes.map(item => String(item.vid)));
  const previousOnly = (previous?.episodes || []).filter(item => !indices.has(Number(item.vid_index)) && !ids.has(String(item.vid)));
  return { ...previous, ...detail, total: Math.max(total, Number(previous?.total) || 0),
    episodes: [...detail.episodes, ...previousOnly].sort((a, b) => a.vid_index - b.vid_index) };
}

async function refreshLibrary({ files, series, settings, dataDir, outputDir, signal, stats, saveMetadata, preservesArtifact, verifyMetadata, saveCollected }) {
  process.env.HG_DOWNLOAD_SERVICE_DATA = dataDir;
  const proxy = createProxyConfig();
  const network = proxy.normalizeSettings({ proxy_enabled: true, proxy_mode: 'system', ...settings });
  proxy.validateDraft(network);
  proxy.applyToEnv(proxy.resolve(network));
  const { setDeviceIdentityFile } = require('./danmaku');
  setDeviceIdentityFile(path.join(dataDir, 'danmaku-client.json'));
  const { fetchEpisodeList } = require('./hongguo');
  const { readEpisodeDirectory } = require('./selection-batch');
  const { exportDownloadMetadata } = require('./download-metadata');
  const { probeDownloadedMedia } = require('./media-inspection');
  const registered = new Map(series.map(item => [String(item.series_id), item]));
  const bySeries = new Map();
  for (const file of files) {
    const group = bySeries.get(file.seriesId) || [];
    group.push(file);
    bySeries.set(file.seriesId, group);
  }

  let processed = 0;
  for (const [seriesId, group] of bySeries) {
    signal.throwIfAborted();
    const source = sourceOf(seriesId);
    const original = registered.get(seriesId);
    let current = original;
    let latest;
    if (availableSources.has(source) && (source === 'hongguo' || settings?.builtin_sources?.[source] !== false)) {
      try {
        const detail = await managedRequestOperation({ operation: 'episodes', signal }, () => fetchEpisodeList(seriesId, {
          force: true, metadata: source !== 'hongguo', contentType: original?.content_type || group[0].hongguoInfo.content_type,
          deadline: requestTime() + 20000,
        }));
        const { total } = readEpisodeDirectory(detail, seriesId);
        current = updatedSeries(original, detail, total);
        latest = new Map(detail.episodes.map(item => [Number(item.vid_index), item]));
      } catch (error) {
        signal.throwIfAborted();
        if (error.code === RATE_LIMITED) {
          stats.deferred++;
          console.warn(`剧目 ${seriesId} 的分集目录待补采，${safeErrorText(error.message)}`);
        } else {
          stats.catalogErrors++;
          console.warn(`剧目 ${seriesId} 的来源分集目录读取失败，保留已有目录`);
        }
      }
    }
    const seriesJobs = new Map();
    const reported = new Set();
    async function refreshOne(task) {
      signal.throwIfAborted();
      const episode = task.hongguoInfo;
      const currentEpisode = latest?.get(Number(episode.vid_index));
      const title = String(current?.series_title || episode.series_title || seriesId).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 100);
      const label = `${title} 第 ${episode.vid_index} 集`;
      try {
        if (currentEpisode && String(currentEpisode.vid) !== String(episode.vid)) {
          stats.skipped++;
          console.warn(`${label} 的来源分集编号已变化，保留原文件`);
          return;
        }
        const check = () => {
          if (fs.realpathSync(outputDir) !== task.root || fs.realpathSync(task.original) !== task.savePath
              || !fileIdentityStillSameObject(task.identity, task.savePath)) throw new Error('视频文件或目录已变化');
        };
        const result = await managedRequestOperation({ operation: 'metadata', taskId: task.id, signal },
          () => exportDownloadMetadata({ savePath: task.savePath, episode, series: current, refresh: true,
            quality: task.actualQuality, fileFingerprint: task.identity.contentHash, sourceProvider: task.sourceProvider,
            probeMedia: probeDownloadedMedia, signal, check, seriesJobs, catalogRefreshed: Boolean(latest),
            preserveMetadata: (episodeId, part) => preservesArtifact?.(source, seriesId, episodeId, part),
            verifyMetadata: (episodeId, kind, file, snapshot) => verifyMetadata?.(source, seriesId, episodeId, kind, file, snapshot),
            onCollected: (episodeId, kind, file, collectedAt) => saveCollected?.(seriesId, episodeId, kind, file,
              episodeId ? Number(episode.vid_index) : null, collectedAt),
          }));
        saveMetadata(task.id, result?.complete ? 'completed' : 'pending');
        const directory = path.dirname(task.savePath);
        if (!reported.has(directory)) {
          reported.add(directory);
          if (result?.series?.public === 'error') stats.seriesErrors++;
        }
        const fields = Object.values(result?.episode || {});
        stats.updated++;
        if (fields.includes('error')) stats.episodeErrors++;
        if (fields.includes('partial')) stats.partial++;
        if (fields.includes('unavailable')) stats.unavailable++;
        const detail = [['媒体', 'media'], ['公开数据', 'public'], ['评论', 'comments'], ['弹幕', 'danmaku']]
          .map(([name, key]) => `${name}=${result?.episode?.[key] || 'unknown'}`).join(' ');
        console.log(`[${processed + 1}/${files.length}] ${label} ${detail}`);
      } catch (error) {
        if (signal.aborted) throw error;
        const reason = safeErrorText(error?.message || '未知错误');
        if (error?.code === RATE_LIMITED) {
          stats.deferred++;
          console.warn(`${label} 待补采，${reason}`);
        } else {
          stats.failed++;
          console.warn(`${label} 写入失败，${reason}`);
        }
      } finally { processed++; }
    }
    for (let offset = 0; offset < group.length; offset += 2) {
      // Wait for both files before releasing the lock, including on cancellation.
      await Promise.allSettled(group.slice(offset, offset + 2).map(refreshOne));
      signal.throwIfAborted();
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'data-dir': { type: 'string' }, 'output-dir': { type: 'string' }, 'series-id': { type: 'string' },
    'dry-run': { type: 'boolean' },
  } });
  const seriesId = values['series-id']?.trim();
  if (!seriesId) throw new Error('请提供要补录的剧目 ID');
  const dataDir = fs.realpathSync(path.resolve(values['data-dir'] || process.env.HG_DOWNLOAD_SERVICE_DATA || path.join(repo, 'state')));
  const configFile = path.join(dataDir, DOWNLOAD_STATE_FILE);
  const outputDir = path.resolve(values['output-dir'] || process.env.HG_DOWNLOAD_SERVICE_OUTPUT || path.join(repo, 'downloads'));
  const root = fs.realpathSync(outputDir);
  const { app } = createNodeDownloadPlatform();
  app.setPath('userData', dataDir);
  if (!values['dry-run'] && !app.requestSingleInstanceLock()) throw new Error('Worker 或另一个补采脚本正在使用资料目录，请停止后重试');
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  let downloadState, scheduler;
  try {
    const { settings, downloadsInDatabase, tasks: legacyTasks, series: legacySeries } = loadSettings(dataDir);
    const hasDatabase = fs.existsSync(configFile);
    if (!hasDatabase && downloadsInDatabase) throw new Error('下载数据库缺失，请恢复资料目录中的数据库文件');
    if (!hasDatabase && !Array.isArray(legacyTasks)) throw new Error('资料目录中没有下载记录');
    const state = hasDatabase ? readDownloadSnapshot(configFile) : { tasks: legacyTasks, series: legacySeries || [] };
    const { files, skipped } = completedFiles(state.tasks, root, seriesId);
    console.log(`剧目 ${seriesId} · ${files.length} 个成品 · 已跳过 ${skipped} 个无法确认的文件`);
    if (values['dry-run'] || !files.length) return;
    const limits = requestSettings();
    downloadState = openDownloadState(configFile);
    if (!hasDatabase) downloadState.initialize(state);
    scheduler = createRequestScheduler({ state: downloadState, ...limits });
    installRequestScheduler(axios, scheduler);
    const records = new Map(state.tasks.map(task => [task.id, task]));
    const stats = { updated: 0, skipped, failed: 0, partial: 0, unavailable: 0, deferred: 0,
      episodeErrors: 0, catalogErrors: 0, seriesErrors: 0 };
    await refreshLibrary({ files: files.map(file => ({ ...file, root })), series: state.series, settings, dataDir,
      outputDir, signal: controller.signal, stats,
      preservesArtifact: (source, id, episodeId, part) => currentArtifact(root, downloadState.getArtifact(source, id, episodeId, artifactKind(part))),
      verifyMetadata(source, seriesId, episodeId, kind, file, snapshot) {
        checkMetadataSnapshot(root, file, snapshot, downloadState.getArtifact(source, seriesId, episodeId, kind));
      },
      saveCollected(seriesId, episodeId, kind, file, index, collectedAt) {
        const record = artifactRecord(root, file, { seriesId, episodeId, kind, index });
        downloadState.registerArtifacts([{ ...record, collectedAt }]);
      },
      saveMetadata(id, status) {
        const task = records.get(id);
        const episode = task.hongguoInfo;
        const ids = { seriesId: String(episode.series_id), episodeId: String(episode.vid), index: Number(episode.vid_index) };
        const idNamed = isIdNamedEpisode(task.savePath, ids.seriesId, ids.episodeId, ids.index);
        const file = task.savePath.replace(/\.mp4$/i, idNamed ? '_metadata.json' : '.metadata.json');
        downloadState.tasks.update([{ ...task, metadata: { status } }], [], episodeArtifacts(root, file, ids, downloadState));
      },
    });
    console.log(`写入 ${stats.updated} 集 · 跳过 ${stats.skipped} 集 · 写入失败 ${stats.failed} 集 · 来源受限 ${stats.unavailable} 集 · 部分采集 ${stats.partial} 集 · 限流延期 ${stats.deferred} 项 · 读取错误 ${stats.episodeErrors} 集 · 目录请求失败 ${stats.catalogErrors} 部 · 剧目资料请求失败 ${stats.seriesErrors} 项`);
    if (stats.failed || stats.partial || stats.deferred || stats.episodeErrors || stats.catalogErrors || stats.seriesErrors) process.exitCode = 1;
  } finally {
    scheduler?.close();
    downloadState?.close();
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    app.releaseSingleInstanceLock();
  }
}

main().catch(error => {
  const message = error instanceof SyntaxError ? '下载记录格式无效' : safeErrorText(error?.message || '运行失败');
  console.error(`[元数据补采] ${message}`);
  process.exitCode = error?.name === 'AbortError' ? 130 : 1;
});
