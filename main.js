// Hongguo Download Service runtime, derived from the Hongguo Drama desktop project.
// Service adaptation and changes dated 2026-12-01. See NOTICE.
const path = require('node:path');

const { app } = require('./src/native/node-download-platform').createNodeDownloadPlatform();

const { downloadServiceOptions, startDownloadService } = require('./src/native/download-service');
const { isSdkPlaybackEnabled, SDK_COLD_TIMEOUT_MS } = require('./src/native/linux-sdk-playback');

let downloadService;

let serviceOptions;

try {
  serviceOptions = downloadServiceOptions(process.env, app.getPath('appData'));
  require('node:fs').mkdirSync(serviceOptions.dataDir, { recursive: true, mode: 0o700 });
  app.setPath('userData', serviceOptions.dataDir);
  app.setPath('downloads', serviceOptions.root);
  process.env.HG_DOWNLOAD_SERVICE_DATA = serviceOptions.dataDir;
  if (!app.requestSingleInstanceLock()) throw new Error('该资料目录已有下载进程在运行');
} catch (error) {
  console.error('[Download Service]', error.message);
  app.exit(1);
}

const fs = require('fs');

const fsp = require('fs/promises');

const axios = require('axios');

const { pipeline } = require('node:stream/promises');

const { randomUUID, createHash } = require('node:crypto');

const hongguo = require('./src/native/hongguo');

const { boundedSignal, throwIfAborted, requestTime } = require('./src/native/request-signal');
const { requestSettings, createRequestScheduler, installRequestScheduler, managedRequestOperation, RATE_LIMITED, MAX_TIMER_MS }
  = require('./src/native/hongguo-request-scheduler');
let upstreamScheduler;

const { normalizeDownloadQuality, meetsDownloadQuality } = require('./src/native/download-quality');

const { decryptInWorker } = require('./src/native/decrypt-worker.cjs');

const { convertBytevc2 } = require('./src/native/bytevc2');

const { createDownloadTemporary, downloadTemporaryOwner, inspectDownloadTemporary, cleanupDownloadTemporary } = require('./src/native/download-temporary');

const { publishDownloadFile, recoverDownloadPublication } = require('./src/native/download-publication');
const { artifactRecord, currentArtifact, deleteArtifactFile, episodeArtifacts } = require('./src/native/artifact-files');
const { outputTaskTypes, partForType } = require('./src/native/collection-state');
const { metadataParts, METADATA_PARTS, artifactKind } = require('./src/native/download-state');
const { createOutputMetadataWorker } = require('./src/native/output-metadata-worker');
const { downloadIdName, idEpisodeFilename, isIdNamedEpisode } = require('./src/native/download-names');
const { setDeviceIdentityFile: setDanmakuIdentityFile } = require('./src/native/danmaku');

const { readFileIdentity, readFileIdentityAsync, sameFileObject, fileIdentityStillSameObject, legacyFileMatches } = require('./src/native/file-identity');
const { resolveFfmpeg, probeVideoInfo, probeDownloadedMedia } = require('./src/native/media-inspection');

const { localMediaEnv } = require('./src/native/child-env');

const { safeErrorText, sanitizeLogValue } = require('./src/native/error-text');

const { pathConflicts, downloadSeriesCatalog, isCatalogEpisodeLocked } = require('./src/native/download-task-view');

const { createProxyConfig } = require('./src/native/proxy-config');
const { createDownloadProxyPool, throwIfDownloadProxyFailed, withoutDownloadProxy } = require('./src/native/download-proxy-pool');
let downloadProxyPool;

const { createProxyManager } = require('./src/native/proxy-manager');

const store = require('./src/store');

const seriesSearch = require('./src/native/series-search');

const { searchHongguo } = require('./src/native/hongguo-search');

const { createSourcePackService } = require('./src/native/source-pack');

const playbackSourceOrder = require('./src/native/source-order');

const { prepareNasExport, inspectNasEpisode, copyNasEpisode, nasEpisodeFilename, checkNasDirectory, nasDirectoryIdentityCurrent } = require('./src/native/nas-export');

for (const level of ['log', 'warn', 'error']) {
  if (typeof console[level] !== 'function') continue;
  const write = console[level].bind(console);
  console[level] = (...args) => write(...args.map(sanitizeLogValue));
}

let quitCleanup = null;

let storageError = null;

store.setErrorHandler?.(payload => {
  storageError = payload;
});

function checkCustomAccess(vid) {
  if (String(vid).startsWith('custom:')) require('./src/native/custom-source').assertEnabled(vid);
}

async function prepareHlsFile(playInfo, output, options = {}) {
  try { return await require('./src/native/hls-media').remuxHls({ url:playInfo.url, output, ffmpeg:resolveFfmpeg('ffmpeg'),
    headers:{ ...(playInfo.userAgent ? {'User-Agent':playInfo.userAgent} : {}), ...(playInfo.referer ? {Referer:playInfo.referer} : {}) },
    useProxy:!String(playInfo.vid).startsWith('custom:'), ...options, checkAccess:() => checkCustomAccess(playInfo.vid) }); }
  catch (error) {
    checkCustomAccess(playInfo.vid);
    if (!options.signal?.aborted && !options.cancelToken?.reason) error.mediaRetryable = true;
    throw error;
  }
}

// ===== 下载任务管理 =====
let downloadTasks = [];

let downloadQueue = [];

let activeDownloads = 0;

const runningDownloads = new Set();

const runningDownloadPaths = new Set();

const downloadRuns = new Map();

let MAX_CONCURRENT_DOWNLOADS = 3;

// ===== 设置 =====
function getDefaultSettings() {
  return {
    // 文件命名模板：可用变量 剧名(series_title) 集数(vid_index) 标题(ep_title)
    name_format: '剧名 集数',
    max_concurrent: 3,
    download_quality: 'auto',
    download_metadata: false,
    custom_sources: [],
    playback_source_order: [...playbackSourceOrder.SOURCE_IDS],
    fast_conversion: false,
    // 实验：红果 App 搜索优先；失败/空结果自动回退官网 API。
    search_app_enabled: false,
    // ===== 网络代理 =====
    // proxy_enabled: 是否启用代理（关闭时忽略系统代理，直连）
    // proxy_mode:    system=跟随系统/环境变量 · custom=手动指定 · direct=强制直连
    proxy_enabled: true,
    proxy_mode: 'system',
    proxy_host: '127.0.0.1',
    proxy_port: 7890,
    proxy_username: '',
    proxy_password: '',
  };
}

// 启动时记下系统或终端原来的代理；代理模块负责保留这份快照。
const proxyConfig = createProxyConfig({ env: process.env });

const normalizeProxySettings = proxyConfig.normalizeSettings;

const proxyManager = createProxyManager({
  config: proxyConfig,
  getSessions: () => [],
  log: message => console.log(message),
  schedule: (...args) => setTimeout(...args),
  cancel: timer => clearTimeout(timer),
});

function resolveProxyConfig(settings) {
  return proxyConfig.resolve(settings);
}

function matchesProxyAuth(authInfo) {
  return proxyManager.matches(authInfo);
}

function applyProxyForStartup(settings) {
  return proxyManager.startup(settings);
}

function getCurrentSettings() {
  const saved = store.getSettings() || {};
  const defaults = getDefaultSettings();
  const merged = { ...defaults, ...saved, root: serviceOptions.root };
  merged.fast_conversion = merged.fast_conversion === true;
  // 保证并发数合法
  const mc = parseInt(merged.max_concurrent, 10);
  MAX_CONCURRENT_DOWNLOADS = Number.isInteger(mc) && mc >= 1 && mc <= 10 ? mc : 3;
  return normalizeProxySettings({ ...merged, max_concurrent: MAX_CONCURRENT_DOWNLOADS });
}

// 净化文件夹/文件名称（移除非法字符、结尾的点和空格、Windows 保留名）
function sanitizeFolderName(name) {
  let cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/^ +/, '');
  // 先按码位截断，避免把 emoji 切成半个；再去掉结尾的点或空格。
  const chars = Array.from(cleaned);
  if (chars.length > 80) cleaned = chars.slice(0, 80).join('');
  cleaned = cleaned.replace(/[. ]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) {
    cleaned = `_${cleaned}`.replace(/[. ]+$/g, '');
  }
  return cleaned;
}

// 按命名模板渲染文件名，返回 名称(不含扩展名) 或 null
function renderName(format, seriesTitle, vidIndex, epTitle) {
  const fmt = String(format || '').trim();
  if (!fmt) return null;
  const vars = {
    'series_title': String(seriesTitle || '').trim(),
    'vid_index': String(vidIndex).padStart(3, '0'),
    'ep_title': String(epTitle || '').trim(),
  };
  const zhMap = {
    '剧名': 'series_title',
    '集数': 'vid_index',
    '标题': 'ep_title',
  };
  const zhRe = /剧名|集数|标题/g;
  let name = fmt
    .replace(zhRe, (w) => zhMap[w] || w)
    .replace(/([A-Za-z]+(?:_[A-Za-z]+)*)/g, (tok) => (vars[tok] !== undefined ? (vars[tok] || '') : tok));
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  return name || null;
}

// ===== 加载/保存下载任务 =====
function restartDownloadTask(task) {
  const { resumeAfterRestart, resumeRetryAt, ...rest } = task;
  const retryAt = resumeRetryAt || task.retryAt;
  return { ...rest, status: retryAt ? 'failed' : 'pending', retryAt, error: retryAt ? task.error : undefined,
    cancelled: false, progress: 0, receivedBytes: 0, totalBytes: 0 };
}

function loadDownloadTasks() {
  const saved = store.getTasks() || [];
  const batches = new Map((store.getDownloadState?.()?.listBatches() || []).map(batch => [batch.id, batch]));
  saved.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
  downloadTasks = saved.map((task) => {
    const inProgress = task.status === 'downloading' || task.status === 'pending';
    const batch = batches.get(task.desktopBatchId);
    if ((batch || task.desktopBatchId && task.desktopBatchRun) && (inProgress || task.resumeAfterRestart)) {
      return restartDownloadTask(task);
    }
    return {
      ...task,
      status: inProgress ? 'failed' : task.status,
      error: inProgress ? '应用关闭时任务中断' : task.error,
      qualityNotice: task.status === 'completed' ? task.qualityNotice || '' : '',
    };
  });
}

/**
 * 从已有下载任务回填短剧档案。
 * 用户可能在这功能上线前就已经下载了不少剧集，没有档案播放页就看不到它们。
 */
function rebuildSeriesRegistryFromTasks() {
  const groups = new Map();
  for (const t of downloadTasks) {
    const info = t.hongguoInfo;
    if (!info || !info.series_id) continue;
    const sid = String(info.series_id);
    if (!groups.has(sid)) {
      groups.set(sid, {
        series_id: sid,
        series_title: info.series_title || '未命名短剧',
        cover: (t.videoInfo && t.videoInfo.cover) || '',
        episodes: new Map(),
      });
    }
    const g = groups.get(sid);
    const idx = Number(info.vid_index) || 0;
    if (!g.episodes.has(idx)) {
      g.episodes.set(idx, {
        vid: String(info.vid),
        vid_index: idx,
        title: info.ep_title || '',
        cover: (t.videoInfo && t.videoInfo.cover) || '',
      });
    }
  }

  let added = 0;
  for (const g of groups.values()) {
    const existing = seriesRegistry.find((s) => String(s.series_id) === g.series_id);
    const list = Array.from(g.episodes.values()).sort((a, b) => a.vid_index - b.vid_index);
    if (!existing) {
      seriesRegistry.push({
        series_id: g.series_id,
        series_title: g.series_title,
        cover: g.cover,
        total: list.length,
        episodes: list,
        updatedAt: 0, // 回填的排在搜索/解析得到的后面
        dismissed: false,
      });
      added++;
    } else if (!existing.dismissed && (!existing.episodes || existing.episodes.length < list.length)) {
      // 档案里的分集不完整时，用任务里能凑出的补上
      existing.episodes = list;
      existing.total = list.length;
      added++;
    }
  }
  if (added > 0) {
    saveSeriesRegistry();
    console.log(`[Series] 从下载任务回填 ${added} 部短剧档案`);
  }
}

function saveDownloadTasks(changed, removed, artifacts = []) {
  const incremental = changed && store.getDownloadState?.();
  const serializable = (incremental ? changed : downloadTasks).map((task) => {
    const { cancelSource, writer, ...rest } = task;
    if (rest.error) rest.error = safeErrorText(rest.error);
    return rest;
  });
  if (incremental) store.saveTaskChanges(serializable, removed, artifacts);
  else store.saveTasks(serializable);
}

/** 重试/继续类操作在持久化失败时恢复任务字段与队列，避免未保存的任务随后被启动。 */
function snapshotQueueTasks(tasks) {
  return {
    previousQueue: [...downloadQueue],
    snapshots: tasks.map(task => ({ task, previous: { ...task } })),
  };
}

function restoreQueueTasks(snapshot) {
  for (const { task, previous } of snapshot.snapshots) {
    for (const key of Object.keys(task)) if (!(key in previous)) delete task[key];
    Object.assign(task, previous);
  }
  downloadQueue = snapshot.previousQueue;
  for (const { task } of snapshot.snapshots) {
    if (task.status === 'failed' && task.retryAt) armSourceRetry(task);
  }
}

// ===== 短剧档案（播放页据此列出完整分集）=====
let seriesRegistry = [];

function loadSeriesRegistry() {
  seriesRegistry = store.getSeries() || [];
}

function saveSeriesRegistry(changed) {
  if (changed && store.getDownloadState?.()) store.saveSeriesChanges(changed);
  else store.saveSeries(seriesRegistry);
}

/**
 * 登记/更新一部短剧。data 需含 series_id 与 episodes。
 * 已有的不覆盖 episodes（避免接口异常时把好数据冲掉），仅补全标题与封面。
 */
function upsertSeriesRegistry(data) {
  if (!data || !data.series_id || !Array.isArray(data.episodes) || data.episodes.length === 0) return;
  const sid = String(data.series_id);
  const idx = seriesRegistry.findIndex((s) => String(s.series_id) === sid);
  const entry = {
    series_id: sid,
    series_title: data.series_title || '未命名短剧',
    cover: data.cover || '',
    total: Math.max(data.episodes.length, ...[data.total, data.episode_count].map(Number).filter(Number.isSafeInteger)),
    content_type: data.content_type || '',
    web_accessible_episodes: data.web_accessible_episodes ?? null,
    ...(Array.isArray(data.tags) && { tags: data.tags }),
    ...(typeof data.completion_status === 'string' && { completion_status: data.completion_status }),
    episodes: data.episodes.map((e) => ({
      vid: String(e.vid),
      vid_index: e.vid_index || 0,
      title: e.title || '',
      cover: e.cover || '',
      content_type: e.content_type || data.content_type || '',
      web_available: e.web_available ?? null,
      locked: e.locked === true,
    })),
    updatedAt: Date.now(),
    dismissed: false, // 用户主动移除过；再次登记时自动恢复显示
    forgotten: false,
  };
  const previous = seriesRegistry[idx];
  const next = idx === -1 ? entry : { ...previous, ...entry, dismissed: false };
  if (idx === -1) seriesRegistry.unshift(next);
  else seriesRegistry[idx] = next;
  try { saveSeriesRegistry([next]); }
  catch (error) {
    if (idx === -1) seriesRegistry.shift();
    else seriesRegistry[idx] = previous;
    throw error;
  }
  return next;
}

// ===== 下载队列调度 =====
// 说明：这里必须「立即返回」。早期实现写成 `await executeDownload(task)`，
// 会让一次调用只启动一个任务、并一直阻塞到该任务结束，
// 导致并发数恒为 1（无论 max_concurrent 设为多少）。
// 现在由 runTask 自行在结束时回调 pumpQueue，调度器只负责按并发上限派发。
let hongguoDownloadReadyAt = 0;

let downloadQueueTimer = null;

function pumpQueue() {
  clearTimeout(downloadQueueTimer);
  downloadQueueTimer = null;
  if (quitCleanup || batchClosing) return;
  downloadQueue = downloadQueue.filter(task => task.status === 'pending');
  // Recovered/retried episodes reuse their series' queue slots without overtaking another series.
  const episodeSlots = new Map();
  downloadQueue.forEach((task, index) => {
    const seriesId = String(task.hongguoInfo?.series_id ?? '');
    const episode = Number(task.hongguoInfo?.vid_index);
    if (!seriesId || !Number.isSafeInteger(episode) || episode < 1) return;
    const slots = episodeSlots.get(seriesId) || [];
    slots.push(index);
    episodeSlots.set(seriesId, slots);
  });
  for (const slots of episodeSlots.values()) {
    const episodes = slots.map(index => downloadQueue[index])
      .sort((a, b) => Number(a.hongguoInfo.vid_index) - Number(b.hongguoInfo.vid_index));
    slots.forEach((index, order) => { downloadQueue[index] = episodes[order]; });
  }
  if (downloadQueue.length) {
    const conflicts = pathConflicts(downloadTasks);
    for (const task of downloadQueue) if (!batchTaskHeld(task)) repairTaskDestination(task, conflicts);
  }
  const sourceCooldown = Math.max(0, hongguoDownloadReadyAt - Date.now());
  const proxyCooldown = downloadProxyPool?.waitMs() || 0;
  let nextStart = Infinity;
  while (activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
    const index = downloadQueue.findIndex(task => {
      if (runningDownloads.has(task.id) || runningDownloadPaths.has(task.savePath) || batchTaskHeld(task)) return false;
      const wait = Math.max(/^\d{1,30}$/.test(String(task.hongguoInfo?.vid || '')) ? sourceCooldown : 0,
        taskUsesDownloadProxy(task) ? proxyCooldown : 0);
      if (wait > 0) nextStart = Math.min(nextStart, wait);
      return wait === 0;
    });
    if (index < 0) break;
    const [task] = downloadQueue.splice(index, 1);
    runningDownloads.add(task.id);
    runningDownloadPaths.add(task.savePath);
    activeDownloads++;
    downloadRuns.set(task.id, runTask(task));
  }
  if (activeDownloads < MAX_CONCURRENT_DOWNLOADS && nextStart < Infinity) {
    downloadQueueTimer = setTimeout(pumpQueue, nextStart);
    downloadQueueTimer.unref?.();
  }
  batchRunner?.wake();
}

async function runTask(task) {
  const destination = task.savePath;
  try {
    await executeDownload(task);
  } catch (error) {
    console.error('[Download Queue] 下载失败:', error);
  } finally {
    if (/^\d{1,30}$/.test(String(task.hongguoInfo?.vid || ''))) {
      hongguoDownloadReadyAt = Math.max(hongguoDownloadReadyAt, Date.now() + 1000);
    }
    activeDownloads--;
    runningDownloads.delete(task.id);
    runningDownloadPaths.delete(destination);
    downloadRuns.delete(task.id);
    if ((!batchClosing) && task.resumeAfterRestart && !batchTaskHeld(task)) {
      try { releaseServiceTasks([task]); } catch (_) { /* The stored retry remains recoverable. */ }
    }
    pumpQueue();
  }
}

/** 把等待中的任务重新排进队列（用于启动时自动续跑 / 一键启动） */
function enqueuePendingTasks() {
  const pending = downloadTasks.filter(
    (t) => t.status === 'pending' && !downloadQueue.some((q) => q.id === t.id)
  );
  for (const t of pending) downloadQueue.push(t);
  return pending.length;
}

// Give temporary source/transport failures a bounded recovery window.
const SOURCE_RETRY_DELAYS = [3, 8, 15].map(minutes => minutes * 60000);

const TRANSFER_RETRY_DELAYS = [10, 30, 60].map(seconds => seconds * 1000);

const REJECTION_RETRY_DELAYS = [15, 30, 60, 120, 300, 600].map(seconds => seconds * 1000);

const sourceRetryTimers = new Map();

let sourceRejectionStreak = 0;

function isTransientRegistrationFailure(error) {
  const app = error?.code === 'DEVICE_REGISTRATION_FAILED' ? error
    : error?.code === 'SOURCE_UNAVAILABLE' && Array.isArray(error.sources)
      ? error.sources.find(item => item.source === 'app') : null;
  return /^(?:TIMEOUT|NETWORK_ERROR|HTTP_(?:408|5\d\d))$/.test(app?.registrationFailure || '');
}

function isDownloadSourceRejection(error) {
  if (error?.code === 'DEVICE_REGISTRATION_FAILED') return !isTransientRegistrationFailure(error);
  return error?.code === 'SOURCE_UNAVAILABLE' && Array.isArray(error.sources)
    && error.sources.some(item => (item.source === 'app' && /^(?:DEVICE_REGISTRATION_FAILED|HTTP_(?:403|429))$/.test(item.code))
      || (item.source === 'openhongguo' && ['RATE_LIMITED', 'HTTP_429'].includes(item.code)));
}

function holdHongguoLookups(delay) {
  hongguoDownloadReadyAt = Math.max(hongguoDownloadReadyAt, Date.now() + delay);
}

function clearHongguoSourceBackoff() {
  sourceRejectionStreak = 0;
  hongguoDownloadReadyAt = 0;
}

function sourceFailureIsTransient(error) {
  const sources = Array.isArray(error?.sources) ? error.sources : [];
  // A timeout on another route cannot repair an explicit App/device rejection.
  if (sources.some(item => item.source === 'app' && /^(?:DEVICE_REGISTRATION_FAILED|HTTP_(?:403|429)|BUSINESS_REJECTED|SECURITY_BLOCKED)$/.test(item.code))) return false;
  return sources.some(item =>
    (item.source === 'web' && /^HTTP_(?:404|410)$/.test(item.code))
    || /^(?:TIMEOUT|NETWORK_ERROR|HTTP_(?:408|5\d\d))$/.test(item.code));
}

function sourceFailureHasEmpty(error) {
  return Array.isArray(error?.sources) && error.sources.some(item => item.code === 'EMPTY_RESPONSE');
}

function sourceFailureIsPublicLimited(error) {
  return error?.code === 'SOURCE_UNAVAILABLE'
    && Array.isArray(error.sources)
    && error.sources.some(item => item.code === 'PUBLIC_ACCESS_LIMITED');
}

function isDeferrableSourceError(task, error) {
  if (error?.code === 'DOWNLOAD_PROXY_UNAVAILABLE') return true;
  if (!/^\d{1,30}$/.test(String(task.hongguoInfo?.vid || '')) && !task.desktopBatchId) return false;
  if (sourceFailureIsPublicLimited(error)) return false;
  if (isTransientRegistrationFailure(error)) return true;
  if (error?.code === 'EMPTY_RESPONSE') return true;
  if (error?.code === 'SOURCE_UNAVAILABLE') {
    const sources = Array.isArray(error.sources) ? error.sources : [];
    return !sources.some(item => item.code === 'SECURITY_BLOCKED')
      && (sourceFailureIsTransient(error) || sourceFailureHasEmpty(error));
  }
  if (error?.mediaStatus === 408 || error?.mediaStatus >= 500 && error?.mediaStatus <= 599) return true;
  if (['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ERR_BAD_RESPONSE', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN',
    'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ERR_NETWORK', 'MEDIA_TRANSFER_ERROR'].includes(error?.code)) return true;
  return [404, 410].includes(error?.mediaStatus) && normalizeDownloadQuality(task.downloadQuality) === 'auto';
}

function armSourceRetry(task) {
  clearTimeout(sourceRetryTimers.get(task.id));
  sourceRetryTimers.delete(task.id);
  if ((batchTaskHeld(task))) return;
  const at = task.retryAt;
  sourceRetryTimers.set(task.id, setTimeout(() => {
    sourceRetryTimers.delete(task.id);
    if (task.status !== 'failed' || task.retryAt !== at || !downloadTasks.includes(task)
      || (batchTaskHeld(task))) return;
    if (Date.now() < at) { armSourceRetry(task); return; }
    repairTaskDestination(task);
    // Keep the plan durable while waiting for a free download slot.
    task.status = 'pending'; task.progress = 0; task.receivedBytes = 0; task.totalBytes = 0; task.cancelled = false;
    delete task.error;
    if (!downloadQueue.some((t) => t.id === task.id)) downloadQueue.push(task);
    try { saveDownloadTasks([task]); }
    catch (error) {
      // store reports storage-error; keep the plan for manual retry or the next launch.
      task.status = 'failed'; task.error = storageError?.error || error.message;
      delete task.retryAt;
      downloadQueue = downloadQueue.filter(t => t.id !== task.id);
      return;
    }
    pumpQueue();
  }, Math.min(MAX_TIMER_MS, Math.max(1000, at - Date.now()))));
}

/** Manual retry, pause and resume take over from any scheduled automatic retry. */
function clearSourceRetry(task) {
  clearTimeout(sourceRetryTimers.get(task.id));
  sourceRetryTimers.delete(task.id);
  delete task.retryAt; delete task.sourceRetries; delete task.sourceRetryLimit;
}

/**
 * 一键暂停：取消进行中的任务、清空等待队列、把等待中的标记为已停止。
 * 返回被暂停的任务数。
 */
function pauseAllTasks(matches = null, preserveForRestart = false) {
  const tasks = downloadTasks.filter(task => (!matches || matches(task)) &&
    (['pending', 'downloading'].includes(task.status) || task.status === 'failed' && task.retryAt));
  const snapshot = snapshotQueueTasks(tasks);
  for (const task of tasks) {
    if (preserveForRestart && task.desktopBatchId) {
      task.resumeAfterRestart = true;
      task.resumeRetryAt = task.retryAt || null;
    } else { delete task.resumeAfterRestart; delete task.resumeRetryAt; }
    task.status = 'stopped'; task.error = '已手动暂停'; task.endTime = Date.now(); task.cancelled = true;
    delete task.retryAt;
    if (!preserveForRestart || !task.desktopBatchId) { delete task.sourceRetries; delete task.sourceRetryLimit; }
  }
  downloadQueue = matches ? downloadQueue.filter(task => !matches(task)) : [];
  try { saveDownloadTasks(tasks); }
  catch (error) { restoreQueueTasks(snapshot); throw error; }
  clearTimeout(downloadQueueTimer);
  downloadQueueTimer = null;
  for (const task of tasks) {
    clearTimeout(sourceRetryTimers.get(task.id));
    sourceRetryTimers.delete(task.id);
    try { task.cancelSource?.cancel('用户一键暂停'); } catch (_) {}
    try { task.writer?.destroy(); } catch (_) {}
    delete task.cancelSource; delete task.writer;
  }
  return tasks.length;
}

// ===== 下载分发 =====
function taskUsesDownloadProxy(task) {
  return task.type === 'hongguo' && !String(task.hongguoInfo?.vid).startsWith('custom:');
}

async function executeDownload(task) {
  if (task.type === 'hongguo') {
    if (!downloadProxyPool || !taskUsesDownloadProxy(task)) return executeHongguoDownload(task);
    return downloadProxyPool.run(() => executeHongguoDownload(task));
  }
  throw new Error('未知任务类型: ' + task.type);
}

// ===== 红果短剧下载 =====
function verifyDownloadDecode(file, cancelToken = null, full = false) {
  const ffmpeg = resolveFfmpeg('ffmpeg');
  if (!ffmpeg) return Promise.reject(Object.assign(new Error('视频解码校验工具不可用，请修复安装后重试'), { code: 'LOCAL_MEDIA_TOOL_ERROR' }));
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) => {
    let settled = false, child;
    const abort = () => {
      if (settled) return;
      try { child?.kill(); } catch (_) {}
      finish(reject, Object.assign(new Error('已取消视频解码校验'), { code: 'ERR_CANCELED' }));
    };
    const cleanup = () => cancelToken?.unsubscribe?.(abort);
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      settle(value);
    };
    if (cancelToken?.reason) {
      finish(reject, Object.assign(new Error('已取消视频解码校验'), { code: 'ERR_CANCELED' }));
      return;
    }
    cancelToken?.subscribe?.(abort);
    child = execFile(ffmpeg, ['-v', 'error', '-xerror', '-nostdin', '-i', file, ...(full ? [] : ['-t', '3']), '-f', 'null', '-'],
      { timeout: 30000, maxBuffer: 2 * 1024 * 1024, env: localMediaEnv() }, (error, stdout, stderr) => {
        if (error) {
          const code = String(error.code || '');
          if (error.killed || error.signal || code === 'ETIMEDOUT' || code === 'ABORT_ERR') {
            return finish(reject, Object.assign(new Error('视频解码校验工具超时或无法运行'), { code: 'LOCAL_MEDIA_TOOL_ERROR', cause: error }));
          }
          if (['ENOENT', 'EACCES', 'EPERM', 'EINVAL'].includes(code)) {
            return finish(reject, Object.assign(new Error('视频解码校验工具不可用，请修复安装后重试'), { code: 'LOCAL_MEDIA_TOOL_ERROR', cause: error }));
          }
          return finish(reject, Object.assign(new Error('视频解码校验失败，文件可能损坏，请重新下载'), { code: 'MEDIA_DECODE_ERROR', cause: error }));
        }
        if (String(stderr || '').trim()) {
          return finish(reject, Object.assign(new Error('视频解码校验失败，文件可能损坏，请重新下载'), { code: 'MEDIA_DECODE_ERROR' }));
        }
        finish(resolve);
      });
  });
}

async function verifyDownloadQuality(file, quality, existing = false, verifyDecode = false, cancelToken = null, expectedDuration = 0) {
  quality = normalizeDownloadQuality(quality);
  const ffprobe = resolveFfmpeg('ffprobe');
  if (!ffprobe) throw Object.assign(new Error('视频检查工具不可用，请修复安装后重试'), { code: 'LOCAL_MEDIA_TOOL_ERROR' });
  const info = await probeVideoInfo(ffprobe, file, undefined, true);
  const prefix = existing ? '已有本地文件' : '片源文件';
  if (!info || ![info.w, info.h, info.duration].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error(`${prefix}缺少有效视频轨、分辨率或时长，未完成下载${existing ? '；文件已保留，请先自行检查或移除' : ''}`);
  }
  if (!meetsDownloadQuality({ width: info.w, height: info.h }, quality)) {
    throw new Error(`${prefix}实际为 ${Math.min(info.w, info.h)}P（${info.w}×${info.h}），不满足 ${quality.toUpperCase()}${existing ? '；文件已保留，如需重新下载请先自行移除本地文件' : '，未自动降级'}`);
  }
  const declared = Number(expectedDuration);
  if (declared > 0 && info.duration < declared - Math.max(1, declared * 0.01)) {
    throw new Error(`${prefix}仅 ${info.duration.toFixed(1)} 秒，短于片源声明的 ${declared.toFixed(1)} 秒，未完成下载`);
  }
  if (verifyDecode) await verifyDownloadDecode(file, cancelToken);
  return `${Math.min(info.w, info.h)}p`;
}

let metadataController;
let outputMetadataWorker;

function logRankEpisode(task, action, error) {
  if (!serviceOptions.rankDownloadMode || !task.hongguoInfo) return;
  const { series_id, vid_index, vid } = task.hongguoInfo;
  console.log(`[Rank Download] ${series_id}/${vid_index}_${vid} ${action}${error ? ` · ${safeErrorText(error)}` : ''}`);
}

function saveMetadataProgress(task, metadata) {
  const previous = task.metadata;
  task.metadata = metadata.error ? { ...metadata, error: safeErrorText(metadata.error) } : metadata;
  try {
    const artifacts = metadata.status === 'completed' ? completeMetadataArtifacts(task) : [];
    saveDownloadTasks([task], [], artifacts);
  } catch (error) { task.metadata = previous; throw error; }
}

function legacyMetadataProgress(row) {
  if (!row) return null;
  const parts = metadataParts(row);
  const samplesDelivered = parts && Object.values(parts).every(part => part.status === 'completed' || part.status === 'skipped'
    || part.status === 'partial' && !part.retryAt && !part.attempts);
  const status = samplesDelivered && row.status !== 'skipped' ? 'completed' : row.status;
  const reason = status === 'skipped' && ['video_changed', 'video_missing', 'outside_output'].includes(row.error) ? row.error : null;
  return { status, ...(reason && { reason }), ...(row.error && !reason && { error: row.error }), ...(row.retry_at && { retryAt: row.retry_at }),
    ...(status === 'pending' || status === 'retry' ? { stage: parts?.base?.status === 'completed' ? 'details' : 'base' } : {}) };
}

function queueDownloadMetadata(task, conflicts, audit = false, batchId) {
  if (!outputMetadataWorker || task.status !== 'completed' || !task.savePath) return false;
  const state = store.getDownloadState();
  const episode = task.hongguoInfo;
  const seriesId = String(episode?.series_id || '');
  const source = selectionSource(seriesId);
  if (!source || !episode?.vid) return false;
  if (!pathInside(serviceOptions.root, task.savePath)) {
    saveMetadataProgress(task, { status: 'skipped', reason: 'outside_output' });
    return false;
  }
  const problem = completeTaskFileError(task, conflicts);
  if (problem) {
    saveMetadataProgress(task, problem.skipReason ? { status: 'skipped', reason: problem.skipReason }
      : { status: 'failed', error: problem.message });
    return false;
  }
  const batches = (batchId ? [batchId] : state.taskConsumers(task))
    .filter(id => { const job = state.getBatch(id); return job && job.origin?.type !== 'outputs'; });
  if (!batches.length) {
    if (task.mediaOnly) return false;
    const id = 'automatic-metadata:' + seriesId;
    if (!state.getBatch(id)) state.createBatch({ id, root: serviceOptions.root, phase: 'settled', origin: { kind: 'automatic', source } }, []);
    batches.push(id);
  }
  const idNamed = isIdNamedEpisode(task.savePath, seriesId, episode.vid, episode.vid_index);
  const episodeId = String(episode.vid);
  const directory = path.dirname(task.savePath);
  const baseFile = task.savePath.replace(/\.mp4$/i, idNamed ? '_metadata.json' : '.metadata.json');
  const detail = seriesRegistry.find(item => String(item.series_id) === seriesId);
  let queued = false;
  for (const id of batches) {
    const existing = state.getMetadataWork(id, seriesId, episodeId);
    if (existing && !audit) continue;
    if (existing && audit && !['completed','failed','skipped'].includes(existing.status)) continue;
    const common = { source, directory, legacy: true, legacyTaskId: task.id, legacyIdentity: JSON.stringify(task.fileIdentity || task.downloadAttempt || null) };
    const reset = audit && existing?.status !== 'failed';
    state.enqueueMetadata(id, seriesId, [
      { ...common, episodeId: '', detail, seriesFilename: idNamed ? downloadIdName(seriesId) + '_metadata.json' : 'series.metadata.json' },
      { ...common, episodeId, episode, baseFile, quality: task.actualQuality, sourceProvider: task.sourceProvider },
    ], { retry: audit, audit: reset });
    const progress = legacyMetadataProgress(state.getMetadataWork(id, seriesId, episodeId));
    if (progress) saveMetadataProgress(task, progress);
    queued = true;
  }
  if (queued) outputMetadataWorker.wake();
  return queued;
}

function mediaArtifact(task, collectedAt) {
  const episode = task.hongguoInfo;
  if (!episode?.series_id || !episode.vid || !task.savePath || !pathInside(serviceOptions.root, task.savePath)) return null;
  return { ...artifactRecord(serviceOptions.root, task.savePath, {
    seriesId: String(episode.series_id), episodeId: String(episode.vid), index: Number(episode.vid_index), kind: 'media',
  }), collectedAt };
}

function completeMetadataArtifacts(task) {
  const ep = task.hongguoInfo;
  const seriesId = String(ep?.series_id || '');
  const episodeId = String(ep?.vid || '');
  if (!seriesId || !episodeId || !task.savePath || !pathInside(serviceOptions.root, task.savePath)) return [];
  const state = store.getDownloadState();
  const source = selectionSource(seriesId);
  const alreadyReady = id => currentArtifact(serviceOptions.root, state?.getArtifact(source, seriesId, id, 'metadata'));
  const idNamed = isIdNamedEpisode(task.savePath, seriesId, episodeId, ep.vid_index);
  const seriesFile = path.join(path.dirname(task.savePath), idNamed ? downloadIdName(seriesId) + '_metadata.json' : 'series.metadata.json');
  const episodeFile = task.savePath.replace(/\.mp4$/i, idNamed ? '_metadata.json' : '.metadata.json');
  const records = [];
  try {
    const record = artifactRecord(serviceOptions.root, seriesFile, { seriesId, kind: 'metadata' });
    const data = JSON.parse(fs.readFileSync(seriesFile, 'utf8'));
    if (!alreadyReady('') && data.kind === 'series' && data.series_id === seriesId && data.source === record.source
        && Array.isArray(data.episodes) && data.episodes.length > 0 &&
        (record.source === 'hongguo' ? data.public?.status === 'available' : data.catalog_status === 'available'))
      records.push(record);
  } catch {}
  return records.concat(episodeArtifacts(serviceOptions.root, episodeFile,
    { seriesId, episodeId, index: Number(ep.vid_index) }, state));
}

function queueAutomaticMetadata(task) {
  if (!task.mediaOnly) queueDownloadMetadata(task);
}

function completePublishedDownload(task, verified) {
  const receipt = task.publication;
  task.fileIdentity = verified.identity;
  task.actualQuality = verified.actualQuality;
  task.status = 'completed'; task.progress = 100; task.endTime = Date.now();
  if (!task.mediaOnly) task.metadata = { status: 'pending' };
  if (['download', 'repair'].includes(task.desktopBatchAdmission)) task.desktopBatchResult = 'downloaded';
  delete task.error; delete task.sourceRetries; delete task.sourceRetryLimit; delete task.retryAt;
  delete task.resumeAfterRestart; delete task.resumeRetryAt; delete task.publication;
  if (task.qualityNotice) task.qualityNotice = task.qualityNotice.replace('正在下载', '已下载');
  try { saveDownloadTasks([task], [], [mediaArtifact(task, new Date(task.endTime).toISOString())].filter(Boolean)); }
  catch (error) { task.publication = receipt; throw error; }
  logRankEpisode(task, '视频已校验并发布');
  queueAutomaticMetadata(task);
}

async function completeRecoveredDownload(task, verified) {
  const directory = path.dirname(task.publication.temporary);
  const record = taskTemporaryRecords(task).find(item => item?.directory === directory);
  if (record) {
    try {
      const cleaned = await cleanupDownloadTemporary(record, downloadTemporaryOwner(task));
      if (cleaned.missing) task.temporaryDownloads = taskTemporaryRecords(task).filter(item => item !== record);
    } catch (_) { /* The temporary ownership record remains available for later cleanup. */ }
  }
  completePublishedDownload(task, verified);
}

async function recoverPublishedDownloads() {
  for (const task of downloadTasks) {
    if (!task.publication || !task.savePath || task.pathConflict || task.nasDestination) continue;
    try {
      if (task.directoryIdentity) validateDirectoryIdentity(task.directoryIdentity, task.savePath);
      const verified = await recoverDownloadPublication(task.savePath, task.publication, { publishPending: false });
      if (verified) await completeRecoveredDownload(task, verified);
    } catch (_) { /* The queued task reports the recovery error when it runs. */ }
  }
}

async function completeNasExports(task) {
  if (!task.nasDestination && !task.nasTargets?.length) return [];
  const warnings = [];
  for (const destination of task.nasDestination ? [task.nasDestination] : task.nasTargets || []) {
    try {
      await copyNasEpisode(task, destination);
    } catch (_) {
      const error = 'NAS 整理失败，请确认共享目录在线后再次点击「下载到 NAS」重试；本地视频已保留';
      warnings.push(error);
    }
  }
  task.nasWarning = warnings.join('；');
  return warnings;
}

async function executeHongguoDownload(task) {
  const { id, hongguoInfo, filename } = task;
  const { vid, series_title } = hongguoInfo || {};
  const source = axios.CancelToken.source();
  task.cancelSource = source;
  let tmpPath, writer, temporary, finalPath;
  let published;
  const numeric = /^\d{1,30}$/.test(String(vid));
  const preferV8 = numeric;
  try {
    task.status = 'downloading'; task.cancelled = false; task.progress = 0; delete task.retryAt;
    delete task.qualityNotice; delete task.actualQuality; delete task.sourceProvider;
    const settings = getCurrentSettings();
    // Old and retried tasks retain their original policy, independent of new defaults.
    const quality = normalizeDownloadQuality(task.downloadQuality);
    const allowLowerQuality = quality !== 'auto' && numeric;
    const notifyQuality = pixels => {
      const lower = allowLowerQuality && pixels > 0 && pixels < Number.parseInt(quality, 10);
      const notice = lower ? `正在下载更低质量片源：${pixels}P（原选 ${quality.toUpperCase()}）` : '';
      if (task.qualityNotice === notice) return;
      task.qualityNotice = notice;
    };
    const verifyReceived = async (file, expectedDuration = 0) => {
      const actual = await verifyDownloadQuality(file, allowLowerQuality ? 'auto' : quality, false, true, source.token, expectedDuration);
      notifyQuality(Number.parseInt(actual, 10));
      return actual;
    };
    const root = String(settings.root || '').trim() || app.getPath('downloads');
    const downloadDir = task.customDir || seriesDownloadDir(root, hongguoInfo?.series_id, series_title);
    finalPath = task.savePath || path.join(downloadDir, filename);
    task.savePath = finalPath;
    task.customDir ||= downloadDir;
    if (task.nasDestination) {
      if (task.pathConflict) throw new Error('NAS 文件路径与其他分集冲突，请检查所选文件夹后重试');
      await checkNasDirectory(task.nasDestination);
    }
    else {
      if (task.directoryIdentity) validateDirectoryIdentity(task.directoryIdentity, task.savePath || path.join(downloadDir, filename));
      fs.mkdirSync(downloadDir, { recursive: true });
      if (!task.directoryIdentity) {
        task.directoryIdentity = readDirectoryIdentity(downloadDir);
        if (downloadTasks.includes(task)) saveDownloadTasks([task]);
      }
    }
    const beforePublish = () => {
      source.token.throwIfRequested();
      if (task.directoryIdentity) validateDirectoryIdentity(task.directoryIdentity, finalPath);
    };
    const publish = async file => {
      published = await publishDownloadFile(file, finalPath, task.actualQuality, receipt => {
        beforePublish();
        task.publication = receipt;
        saveDownloadTasks([task]);
      }, beforePublish);
    };
    if (task.publication) {
      published = await recoverDownloadPublication(finalPath, task.publication, { beforeLink: beforePublish });
      if (published) {
        await completeNasExports(task);
        await completeRecoveredDownload(task, published);
        return;
      }
    }
    // Earlier versions could leave an incomplete file at the final path after interruption.
    if (taskTemporaryRecords(task).length && fs.existsSync(finalPath)) await verifyDownloadDecode(finalPath, source.token, true);
    // Recheck source access before reusing an existing third-party file or URL.
    let checkedPlayInfo;
    if (/^(xifan|hema|reelshort|dramabox|custom):/.test(String(vid))) {
      try {
        checkedPlayInfo = await managedRequestOperation({ operation: 'playback', batchId: task.desktopBatchId, taskId: task.id },
          () => hongguo.fetchPlayUrlSingle(vid, hongguoInfo?.series_id, { quality }));
        if (!checkedPlayInfo?.url) throw new Error(checkedPlayInfo?.error || '来源未开放该集');
      } catch (error) {
        source.token.throwIfRequested();
        throwIfDownloadProxyFailed();
        throw error;
      }
    }
    // Existing complete files need no additional media transfer.
    source.token.throwIfRequested();
    let local = null;
    if (!task.nasDestination && !hasCompleteTaskFile(task)) {
      const episode = { vid, vid_index: hongguoInfo.vid_index, title: hongguoInfo.ep_title };
      let candidates = localEpisodeCandidates(recentDownloadDirectoryIndex(root), { ...settings, root },
        hongguoInfo.series_id, series_title)(episode);
      if (taskTemporaryRecords(task).length) candidates = candidates.filter(candidate => candidate.file === finalPath);
      local = await reusableLocalEpisode(candidates, hongguoInfo.series_id, episode, quality);
      source.token.throwIfRequested();
      if (local) { Object.assign(task, local); finalPath = local.savePath; }
    }
    if (local || fs.existsSync(finalPath)) {
      if (!hasCompleteTaskFile(task)) throw new Error('已有本地文件不完整或路径冲突，文件已保留，请先自行检查或移除');
      task.actualQuality = local?.actualQuality || await verifyDownloadQuality(finalPath, quality, true);
      source.token.throwIfRequested();
      await completeNasExports(task);
      source.token.throwIfRequested();
      task.fileIdentity = readFileIdentity(finalPath);
      task.status = 'completed'; task.progress = 100; task.endTime = Date.now();
      if (!task.mediaOnly) task.metadata = { status: 'pending' };
      if (['download', 'repair'].includes(task.desktopBatchAdmission)) task.desktopBatchResult = 'existing';
      delete task.sourceRetries; delete task.sourceRetryLimit;
      saveDownloadTasks([task], [], [mediaArtifact(task)].filter(Boolean));
      logRankEpisode(task, '复用本地视频');
      queueAutomaticMetadata(task);
      return;
    }
    temporary = await createDownloadTemporary(downloadDir, { owner:downloadTemporaryOwner(task), onChange:record => {
      if (!downloadTasks.includes(task) || task.temporaryDownloads != null && !Array.isArray(task.temporaryDownloads)) throw new Error('任务记录已变化，已保留文件和记录，请重试');
      task.temporaryDownloads ||= [];
      if (!task.temporaryDownloads.includes(record)) task.temporaryDownloads.push(record);
      saveDownloadTasks([task]);
    } });
    tmpPath = temporary.input;
    if (preferV8) {
      task.qualityNotice = '正在获取完整片源';
    }
    await withMediaRecovery(vid, hongguoInfo?.series_id, { playInfo: checkedPlayInfo, quality, allowLowerQuality,
      batchId: task.desktopBatchId, taskId: task.id,
      content_type: hongguoInfo?.content_type, force: true, cancelToken: source.token,
      onSourceReady: () => {
        if (numeric) clearHongguoSourceBackoff();
        if (task.qualityNotice === '正在获取完整片源') {
          task.qualityNotice = '';
        }
      } }, async playInfo => {
      source.token.throwIfRequested();
      task.sourceProvider = playInfo.sourceProvider || playInfo.source || 'app';
      const bytevc2Executable = playInfo.codec === 'bytevc2' ? requireBytevc2Executable() : null;
      notifyQuality(Math.min(Number(playInfo.width), Number(playInfo.height)));
      task.progress = 0; task.receivedBytes = 0; task.totalBytes = 0;
      if (playInfo.format === 'hls' || !playInfo.format && /\.m3u8$/i.test(new URL(playInfo.url).pathname)) {
        await prepareHlsFile(playInfo,tmpPath,{cancelToken:source.token,onProgress:received => { task.receivedBytes = received; }});
        task.actualQuality = await verifyReceived(tmpPath, playInfo.duration);
        await temporary.checkInput();
        source.token.throwIfRequested(); checkCustomAccess(vid);
        await publish(tmpPath);
        return;
      }
      const response = await requestMedia(playInfo, { cancelToken: source.token });
      source.token.throwIfRequested();
      const totalLength = Number(response.headers['content-length']) || 0;
      task.totalBytes = totalLength;
      writer = fs.createWriteStream(tmpPath); task.writer = writer;
      let received = 0, lastProgress = 0;
      response.data.on('data', chunk => {
        received += chunk.length; task.receivedBytes = received;
        task.progress = totalLength ? Math.min(99, Math.floor(received / totalLength * 100)) : 0;
        if (Date.now() - lastProgress >= 150 || received === totalLength) {
          lastProgress = Date.now();
        }
      });
      // pipeline rejects on either side and destroys both streams (including abrupt CDN close).
      await pipeline(response.data, writer);
      source.token.throwIfRequested();
      if (!received || (totalLength && received !== totalLength)) throw mediaTransferError('视频下载不完整，请重试');
      if (playInfo.contentKey || playInfo.codec === 'bytevc2') {
        const decodedPath = temporary.output;
        try {
          if (playInfo.codec === 'bytevc2') {
            const notice = task.qualityNotice;
            let conversionMeta;
            const progress = (seconds, phase = 'transcoding', meta = conversionMeta) => {
              conversionMeta = meta;
              task.progress = Math.min(99, Math.floor(seconds / playInfo.duration * 100));
              task.qualityNotice = phase === 'queued' ? '视频已下载，等待其他视频转换完成'
                : conversionNotice(meta) || '视频已下载，正在转换为可播放格式';
            };
            try {
              await convertBytevc2({ executable: bytevc2Executable, input: tmpPath, output: decodedPath,
                fastConversion: getCurrentSettings().fast_conversion,
                contentKey: playInfo.contentKey, duration: playInfo.duration, cancelToken: source.token, onProgress: progress,
                onPhase: (phase, meta) => progress(0, phase, meta), reserveOutput: temporary.reserveOutput });
            } finally { task.qualityNotice = notice || ''; }
          } else {
            await temporary.reserveOutput();
            await decryptContentKeyFile(tmpPath, decodedPath, playInfo.contentKey, { cancelToken: source.token, cleanupOutput: temporary.removeOutput });
          }
          task.actualQuality = await verifyReceived(decodedPath, playInfo.duration);
          await temporary.checkOutput();
          source.token.throwIfRequested();
          await publish(decodedPath);
        } catch (error) {
          await temporary.removeOutput().catch(() => {});
          throw error;
        }
      } else if (playInfo.spadeA) {
        const key = hongguo.deriveKey(playInfo.spadeA);
        if (!key) throw new Error('Key 派生失败');
        // Decrypt to another temporary file; never expose partial data as a completed MP4.
        const decodedPath = temporary.output;
        try {
          await temporary.reserveOutput();
          await decryptInWorker({ srcPath: tmpPath, dstPath: decodedPath, key }, { cancelToken: source.token });
          task.actualQuality = await verifyReceived(decodedPath, playInfo.duration);
          await temporary.checkOutput();
          source.token.throwIfRequested();
          await publish(decodedPath);
        }
        catch (error) {
          await temporary.removeOutput().catch(() => {});
          throw error;
        }
      } else {
        task.actualQuality = await verifyReceived(tmpPath, playInfo.duration);
        await temporary.checkInput();
        source.token.throwIfRequested();
        await publish(tmpPath);
      }
    });
    await completeNasExports(task);
    source.token.throwIfRequested();
    completePublishedDownload(task, published);
  } catch (error) {
    if (writer && !writer.destroyed) writer.destroy();
    task.qualityNotice = '';
    // Once the verified final file is published, a late cancel only affects NAS export.
    if (task.publication && finalPath) {
      try {
        const verified = await recoverDownloadPublication(finalPath, task.publication, { publishPending: false });
        if (verified) { completePublishedDownload(task, verified); return; }
      } catch (_) { /* Fall through to the normal cancellation/error state. */ }
    }
    // A retry may already be queued; the cancelled old run must not overwrite it.
    if (source.token.reason || axios.isCancel(error) || task.cancelled) {
      if (task.status !== 'pending') {
        task.status = 'stopped'; task.error = ''; task.endTime = Date.now();
      }
    } else if (error.code === RATE_LIMITED) {
      task.status = 'failed';
      task.retryAt = error.retryAt;
      task.error = error.message;
      withoutDownloadProxy(() => armSourceRetry(task));
    } else {
      const retries = task.sourceRetries || 0;
      const publicLimited = numeric && sourceFailureIsPublicLimited(error);
      const accessible = Number(task.hongguoInfo?.web_accessible_episodes);
      task.status = 'failed';
      task.error = publicLimited
        ? `本集不在官网公开片源范围${Number.isSafeInteger(accessible) && accessible > 0 ? `（公开源只提供前 ${accessible} 集）` : ''}；后续集需在官方 App 观看，本应用不绕过登录、付费或 DRM。`
        : error.code === 'EEXIST' ? '下载临时文件发生冲突或已变化，已有文件已保留，请重试' : error.message;
      task.endTime = Date.now();
      const rejection = numeric && isDownloadSourceRejection(error);
      const rejectionRetry = !publicLimited && (rejection || isTransientRegistrationFailure(error)
        || error.code === 'EMPTY_RESPONSE' || error.code === 'SOURCE_UNAVAILABLE' && sourceFailureHasEmpty(error));
      const delays = rejectionRetry ? REJECTION_RETRY_DELAYS
        : error.code === 'SOURCE_UNAVAILABLE' || [404, 410].includes(error.mediaStatus)
          ? SOURCE_RETRY_DELAYS : TRANSFER_RETRY_DELAYS;
      if (rejectionRetry) {
        holdHongguoLookups(REJECTION_RETRY_DELAYS[Math.min(sourceRejectionStreak, REJECTION_RETRY_DELAYS.length - 1)]);
        sourceRejectionStreak++;
      }
      if (!publicLimited && retries < delays.length && (rejection || isDeferrableSourceError(task, error))) {
        const delay = Math.ceil(Math.max(delays[retries], error.retryAfterMs || 0) / 1000) * 1000;
        task.sourceRetries = retries + 1; task.retryAt = Date.now() + delay; task.sourceRetryLimit = delays.length;
        const wait = delay >= 120000 ? `${delay / 60000} 分钟` : `${delay / 1000} 秒`;
        task.error = `${error.message} 将在 ${wait}后自动重试（${retries + 1}/${delays.length}）。`;
        withoutDownloadProxy(() => armSourceRetry(task));
      } else if (publicLimited) {
        delete task.sourceRetries;
        delete task.sourceRetryLimit;
        delete task.retryAt;
      }
      if (error.code === 'ENOSPC' && task.desktopBatchId) pauseBatchForDisk(task.desktopBatchId, task);
    }
    saveDownloadTasks([task]);
    if (task.status === 'failed') logRankEpisode(task, task.retryAt ? '等待重试' : '下载失败', task.error);
  } finally {
    if (temporary) {
      const result = await temporary.cleanup().catch(() => null);
      if (!result?.missing) console.warn('下载临时文件未清理完毕，已保留身份记录供后续安全清理');
      if (result?.missing) {
        task.temporaryDownloads = task.temporaryDownloads.filter(record => record !== temporary.record);
        try { saveDownloadTasks([task]); } catch (_) { /* The stored receipt remains recoverable on restart. */ }
      }
    }
    if (task.cancelSource === source) delete task.cancelSource;
    if (task.writer === writer) delete task.writer;
  }
}

// ===== 浏览：分类页（含题材筛选与分页）=====
const BROWSE_CATEGORIES = [
  { slug: 'real-drama', label: '真人剧' },
  { slug: 'comic-drama', label: '漫剧' },
  { slug: 'ai-drama', label: 'AI剧' },
  { slug: 'comic', label: '漫画' },
  { slug: 'hot-drama', label: '综合热播榜', group: 'rank' },
  { slug: 'hot-real-drama', label: '真人热播榜', group: 'rank' },
  { slug: 'hot-comic-drama', label: '漫剧热播榜', group: 'rank' },
  { slug: 'hot-ai-drama', label: 'AI 热播榜', group: 'rank' },
];

async function browseListForOptions(options) {
  if ((['xifan', 'hema'].includes(options?.source) && getCurrentSettings().builtin_sources?.[options.source] === false)
    || (['reelshort', 'dramabox'].includes(options?.source) && getCurrentSettings().builtin_sources?.[options.source] !== true)) return { success: false, results: [], error: '此来源已关闭，可在设置中重新开启' };
  if (proxyStartupFallback) return { success: false, error: '网络代理配置无效，请先在设置中修复或明确关闭代理。' };
  if ((!options?.source || options.source === 'hongguo') && options?.catalogChannel != null
    && !['app', 'web'].includes(options.catalogChannel)) return { success: false, error: '不支持的红果目录线路' };
  const moduleName = String(options?.source).startsWith('custom:') ? './src/native/custom-source' : options?.source === 'hema' ? './src/native/hema'
    : options?.source === 'xifan' ? './src/native/xifan'
    : options?.source === 'reelshort' ? './src/native/reelshort'
    : options?.source === 'dramabox' ? './src/native/dramabox'
      : options?.catalogChannel === 'web' ? './src/native/catalog' : './src/native/hongguo-app-catalog';
  const catalogOptions = moduleName === './src/native/catalog'
    ? { ...options, allowTrustedDns: resolveProxyConfig(getCurrentSettings()).mode === 'direct' } : options;
  return require(moduleName).browseList(catalogOptions, (authInfo, callback) => {
    if (matchesProxyAuth(authInfo)) callback(proxyManager.activeAuth.username, proxyManager.activeAuth.password);
    else callback();
  });
}

let proxyStartupFallback = false;

async function searchAtSource(keyword, { source, page, channel, cursor, deadline }) {
  if (source === 'xifan' || source === 'hema') {
    if (getCurrentSettings().builtin_sources?.[source] === false)
      throw new Error('此来源已关闭，可在设置中重新开启');
    const adapter = source === 'xifan' ? require('./src/native/xifan') : require('./src/native/hema');
    const response = await adapter.search(keyword, page, { deadline });
    return { ...response, total: response.total || null };
  }
  if (source !== 'hongguo') throw new Error('不支持的搜索来源');
  if (channel === 'app') {
    const response = await require('./src/native/hongguo-app-search').searchApp(keyword, { page, cursor, deadline });
    return { ...response, total: response.total || null };
  }
  const response = await searchHongguo(keyword, { page, deadline });
  return { ...response, success: true };
}

function requireBytevc2Executable() {
  const executable = resolveFfmpeg('librempeg');
  if (!executable) throw Object.assign(new Error('请安装支持 ByteVC2 的 Librempeg，并将 librempeg 加入 PATH'), { code: 'LOCAL_MEDIA_TOOL_ERROR' });
  return executable;
}

function pathInside(root, target) {
  if (!root || !target) return false;
  let base = path.resolve(String(root));
  let file = path.resolve(String(target));
  const inside = directory => {
    const rel = path.relative(directory, file);
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const underConfiguredRoot = inside(base);
  try { if (fs.existsSync(base)) base = fs.realpathSync(base); } catch (_) {}
  if (!underConfiguredRoot && !inside(base)) return false;
  try { if (fs.existsSync(file)) file = fs.realpathSync(file); } catch (_) {}
  return inside(base);
}

function readDirectoryIdentity(directory) {
  directory = fs.realpathSync(directory);
  const stat = fs.statSync(directory);
  if (!stat.isDirectory()) throw new Error('下载目录不可用');
  return { directory, device: stat.dev, ino: stat.ino };
}

function fileIdentityMatches(identity, file) {
  try {
    const current = readFileIdentity(file);
    return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs', 'contentHash']
      .every(key => identity?.[key] === current[key]);
  } catch (_) { return false; }
}

function validateDirectoryIdentity(identity, file) {
  try {
    const stat = fs.lstatSync(identity.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.device
      || fs.realpathSync(identity.directory) !== identity.directory
      || fs.realpathSync(path.dirname(file)) !== identity.directory) throw new Error();
    // shortcut: same path+device can be a fresh replacement; the inode disambiguates on stable-ID filesystems.
    if (Number.isSafeInteger(identity.ino) && identity.ino > 0
      && Number.isSafeInteger(stat.ino) && stat.ino > 0
      && stat.ino !== identity.ino) throw new Error();
  } catch (_) { throw new Error('下载目录不可用或挂载已变化，已保留文件和任务记录；请确认原目录后重试'); }
}

/** 同步核验 NAS 根目录、目标目录的设备与真实路径，防止错挂载同名文件被误认。 */
function nasDestinationCurrent(destination, file) {
  try {
    if (!destination?.root || !destination?.directory) return false;
    const root = fs.lstatSync(destination.root);
    if (!root.isDirectory() || root.isSymbolicLink() || root.dev !== destination.device
      || fs.realpathSync(destination.root) !== destination.root) return false;
    const directory = fs.lstatSync(destination.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.dev !== destination.device
      || fs.realpathSync(destination.directory) !== destination.directory) return false;
    if (!nasDirectoryIdentityCurrent(destination)) return false;
    return pathInside(destination.directory, file);
  } catch (_) { return false; }
}

function isRegularFile(file) {
  try { return fs.lstatSync(file).isFile(); } catch (_) { return false; }
}

function ordinarySourceFolder(seriesId) {
  return String(seriesId).startsWith('dramabox:') ? 'DramaBox' : String(seriesId).startsWith('reelshort:') ? 'ReelShort'
    : String(seriesId).startsWith('hema:') ? '河马短剧' : String(seriesId).startsWith('xifan:') ? '西饭短剧' : '红果短剧';
}

function rankSeriesDirectory(root, seriesId) {
  if (serviceOptions.rankDownloadMode && /^\d{1,30}$/.test(String(seriesId))) return path.join(root, String(seriesId));
  return null;
}

function seriesDownloadDir(root, seriesId, seriesTitle) {
  const rankDirectory = rankSeriesDirectory(root, seriesId);
  if (rankDirectory) return rankDirectory;
  const title = sanitizeFolderName(seriesTitle) || '未命名短剧';
  const suffix = createHash('sha256').update(String(seriesId)).digest('hex').slice(0, 12);
  return path.join(root, ordinarySourceFolder(seriesId), `${title}-${suffix}`);
}

function completeTaskFileError(task, conflicts) {
  if (!task?.savePath) return { message: '缺少视频保存路径' };
  let stat;
  try {
    stat = fs.lstatSync(task.savePath);
  } catch (error) {
    if (error.code === 'ENOENT') return { skipReason: 'video_missing' };
    if (error.code === 'EACCES' || error.code === 'EPERM') return { message: '当前 Worker 无权访问视频路径' };
    return { message: '读取视频路径失败' };
  }
  if (task.pathConflict || (conflicts ? conflicts.get(task.savePath)?.has(task)
    : downloadTasks.some(other => other !== task && other.savePath === task.savePath
      && !taskMatchesEpisode(other, task.hongguoInfo?.series_id, task.hongguoInfo)))) return { message: '多个分集的保存路径冲突' };
  if (task.nasDestination) {
    if (!nasDestinationCurrent(task.nasDestination, task.savePath)) return { message: 'NAS 下载目录不可用或挂载已变化' };
  } else if (task.directoryIdentity) {
    try { validateDirectoryIdentity(task.directoryIdentity, task.savePath); }
    catch (_) { return { skipReason: 'video_changed' }; }
  }
  if (!stat.isFile() || stat.size <= 1024 * 100) return { skipReason: 'video_changed' };
  const matches = task.fileIdentity ? fileIdentityStillSameObject(task.fileIdentity, task.savePath)
    : legacyFileMatches(task, task.savePath);
  return matches ? null : { skipReason: 'video_changed' };
}

function hasCompleteTaskFile(task, conflicts) {
  return !completeTaskFileError(task, conflicts);
}

function readVerifiedTaskIdentity(task) {
  const previous = task.fileIdentity;
  if (previous?.contentHash) return previous;
  const identity = readFileIdentity(task.savePath);
  if (previous ? !sameFileObject(previous, identity) : !legacyFileMatches(task, task.savePath))
    throw new Error('视频文件已变化');
  return identity;
}

function repairTaskDestination(task, knownConflicts) {
  const conflicts = knownConflicts
    ? knownConflicts.get(task.savePath)?.has(task) && knownConflicts.get(task.savePath)
    : downloadTasks.filter(other => other !== task && other.savePath === task.savePath
      && !taskMatchesEpisode(other, task.hongguoInfo?.series_id, task.hongguoInfo));
  if (conflicts && (conflicts.size || conflicts.length)) for (const item of [task, ...conflicts]) item.pathConflict = true;
  if (!task.pathConflict) return;
  const info = task.hongguoInfo || {};
  if (task.nasDestination || isIdNamedEpisode(task.savePath, info.series_id, info.vid, info.vid_index)) return;
  const settings = getCurrentSettings();
  if (!task.classifiedDownload || !task.customDir) {
    task.customDir = seriesDownloadDir(settings.root || app.getPath('downloads'), info.series_id, info.series_title);
  }
  const filename = task.classifiedDownload ? selectionEpisodeFilename(info.vid_index)
    : uniqueEpisodeFilename(settings, info.series_title, { vid_index: info.vid_index, title: info.ep_title });
  const suffix = createHash('sha256').update(String(info.vid)).digest('hex').slice(0, 8);
  task.filename = filename.replace(/\.mp4$/, `-${suffix}.mp4`);
  task.savePath = path.join(task.customDir, task.filename);
  if (task.directoryIdentity && path.resolve(task.customDir) !== path.resolve(task.directoryIdentity.directory)) delete task.directoryIdentity;
  task.pathConflict = false;
}

function uniqueEpisodeFilename(settings, title, episode) {
  const index = String(episode.vid_index).padStart(3, '0');
  const format = settings.name_format || '';
  const rendered = renderName(format, title, episode.vid_index, episode.title) || title;
  return `${rendered}${/集数|vid_index/.test(format) ? '' : `_第${index}集`}.mp4`;
}

function taskTemporaryRecords(task) {
  return task.temporaryDownloads == null ? [] : Array.isArray(task.temporaryDownloads) ? task.temporaryDownloads : [task.temporaryDownloads];
}

function untrackedTemporaryDirectories(directory) {
  const recorded = new Set(downloadTasks.flatMap(task => taskTemporaryRecords(task).map(record => record?.directory)));
  try { return fs.readdirSync(directory).filter(name => /^\.hongguo-download-[A-Za-z0-9]{6}$/.test(name))
    .map(name => path.join(directory, name)).filter(file => !recorded.has(file)); }
  catch (error) { return error.code === 'ENOENT' ? [] : [directory]; }
}

function hasPendingTemporaries(task) {
  return taskTemporaryRecords(task).length > 0 || !!task.savePath && untrackedTemporaryDirectories(path.dirname(task.savePath)).length > 0;
}

/** Same media headers and cancellation apply to download and playback. */
async function requestMedia(playInfo, options = {}) {
  const url = new URL(playInfo.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('无效播放地址');
  checkCustomAccess(playInfo.vid);
  const web = playInfo.source === 'web';
  const safeNetwork = playInfo.source === 'dramabox'
    ? require('./src/native/dramabox').mediaRequestOptions(url.href)
    : {
        ...require('./src/native/web-media-guard').webMediaRequestOptions(url.href),
        ...(String(playInfo.vid).startsWith('custom:') ? { proxy: false } : {}),
      };
  const config = { method: 'GET', url: url.href, hgQueue: 'direct', responseType: 'stream', timeout: 60000, ...options,
    ...safeNetwork,
    headers: { 'User-Agent': playInfo.userAgent || (web ? hongguo.WEB_UA : hongguo.UA), 'Accept-Encoding': 'identity',
      ...((playInfo.referer || web) ? { Referer: playInfo.referer || hongguo.WEB_REFERER } : {}), ...options.headers } };
  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { response = await axios(config); break; }
    catch (error) {
      error.response?.data?.destroy?.();
      const status = error.response?.status;
      const cancelled = config.signal?.aborted || config.cancelToken?.reason || axios.isCancel(error);
      if (!cancelled && (error.code === 'ERR_WEB_MEDIA_ADDRESS' || error.cause?.code === 'ERR_WEB_MEDIA_ADDRESS')) {
        hongguo.markWebMediaFailure?.(playInfo);
        const msg = web
          ? '官网片源地址不安全，正在尝试其他片源'
          : '片源地址校验未通过（域名解析到非公网地址，若开启代理/VPN 请检查 Fake-IP 或 DNS 设置）';
        throw Object.assign(mediaTransferError(msg), { code: 'ERR_WEB_MEDIA_ADDRESS' });
      }
      const retryable = web ? [404, 410].includes(status) || status >= 500 && status <= 599 : status === 403;
      if (!cancelled && attempt === 0 && retryable) {
        if (['app', 'api'].includes(playInfo.source) && config.headers.Referer) delete config.headers.Referer;
        else if (['app', 'api'].includes(playInfo.source) && !config.headers.Referer) config.headers.Referer = hongguo.VIDEO_REFERER;
        continue;
      }
      if (!cancelled && config.method === 'GET' && (retryable || status === 403)) hongguo.markWebMediaFailure?.(playInfo);
      if (!cancelled && status) {
        const failure = new Error(`片源请求失败（HTTP ${status}），请重新连接片源`);
        failure.mediaRetryable = [403, 404, 408, 410].includes(status) || status >= 500 && status <= 599;
        failure.mediaStatus = status;
        throw failure;
      }
      throw error;
    }
  }
  if ([200, 206].includes(response.status) && /(?:text\/html|application\/json)/i.test(response.headers['content-type'] || '')) {
    response.data.destroy();
    throw mediaTransferError('片源返回了错误页面，请重新获取片源');
  }
  if (config.method === 'GET' && !config.headers.Range && response.status === 206) {
    const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers['content-range'] || '');
    if (!range || Number(range[1]) + 1 !== Number(range[2])) {
      response.data.destroy();
      throw mediaTransferError('视频响应不完整，请重新获取片源');
    }
    response.headers['content-length'] = range[2];
  }
  return response;
}

function mediaTransferError(message) {
  return Object.assign(new Error(message), { code: 'MEDIA_TRANSFER_ERROR', mediaRetryable: true });
}

function awaitMediaOperation(promise, signal, timeout = 0) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (settle, value) => {
      clearTimeout(timer); signal.removeEventListener('abort', abort); settle(value);
    };
    const abort = () => finish(reject, Object.assign(new Error('已取消媒体请求'), { code: 'ERR_CANCELED' }));
    if (timeout) timer = setTimeout(() => finish(reject, mediaTransferError('获取片源超时，请稍后重试')), timeout);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    // The shared provider may finish later; only this consumer's wait is cancelled.
    Promise.resolve(promise).then(value => finish(resolve, value), error => finish(reject, error));
  });
}

/** Retry the complete operation so a broken body never counts as a successful download. */
async function withMediaRecovery(vid, seriesId, options, consume) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  options.cancelToken?.subscribe(abort);
  const cancelled = () => {
    options.cancelToken?.throwIfRequested();
    if (options.signal?.aborted || controller.signal.aborted) throw Object.assign(new Error('已取消媒体请求'), { code: 'ERR_CANCELED' });
  };
  const recoverable = error => isDownloadSourceRejection(error) || isTransientRegistrationFailure(error)
    || error?.code === 'EMPTY_RESPONSE' || sourceFailureHasEmpty(error) ? false : error?.code === 'SOURCE_UNAVAILABLE'
    ? sourceFailureIsTransient(error)
    : error?.mediaRetryable || error?.code === 'MEDIA_DECODE_ERROR'
      || ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ERR_BAD_RESPONSE', 'ERR_STREAM_PREMATURE_CLOSE', 'EAI_AGAIN'].includes(error?.code);
  const isHongguo = /^\d{1,30}$/.test(String(vid));
  const rounds = options.recover !== false && isHongguo ? 3 : 1;
  const requestLabels = { taskId: options.taskId, batchId: options.batchId };
  let lastError, decodeFailure, transfers = 0;
  try {
    for (let round = 0; round < rounds; round++) {
      cancelled();
      if (round) {
        let timer;
        try { await awaitMediaOperation(new Promise(resolve => { timer = setTimeout(resolve, round * 500); }), controller.signal); }
        finally { clearTimeout(timer); }
      }
      cancelled();
      let info, lookup;
      try {
        info = !round && options.playInfo;
        if (!info) {
          const resolve = async () => {
            const sdkBudget = isSdkPlaybackEnabled(String(vid)) ? SDK_COLD_TIMEOUT_MS : 0;
            lookup = boundedSignal(controller.signal, 30000 + sdkBudget);
            const resolved = await awaitMediaOperation(hongguo.fetchPlayUrlSingle(vid, seriesId,
              { quality: options.quality, allowLowerQuality: options.allowLowerQuality,
                content_type: options.content_type,
                force: options.force || round > 0, signal: lookup.signal }), lookup.signal);
            throwIfAborted(lookup.signal);
            return resolved;
          };
          info = await managedRequestOperation({ ...requestLabels, operation: 'playback',
            reportPlayback: isHongguo ? upstreamScheduler?.reportPlayback : undefined }, resolve);
        }
      } catch (error) {
        cancelled();
        throwIfDownloadProxyFailed();
        if (lookup?.signal.aborted && lookup.signal.reason?.name === 'TimeoutError') error = mediaTransferError('获取片源超时，请稍后重试');
        if (!recoverable(error)) throw error;
        lastError = error;
        continue;
      } finally {
        lookup?.dispose();
      }
      cancelled();
      if (!info?.url) {
        throwIfDownloadProxyFailed();
        lastError = Object.assign(new Error(info?.error || '未获取到有效播放地址'), { code: info?.code, sources: info?.sources });
        if (!recoverable(lastError) || info?.locked) throw lastError;
        continue;
      }
      options.onSourceReady?.();
      if (isHongguo) upstreamScheduler?.reportPlayback({ ...requestLabels,
        route: info.sourceProvider || info.source, outcome: 'selected' });
      const seen = new Set();
      for (const candidate of [info, ...(options.recover === false ? [] : info.variants || info.candidates || [])]) {
        const identity = JSON.stringify([candidate.url, candidate.contentKey, candidate.spadeA, candidate.userAgent, candidate.referer]);
        if (!candidate.url || seen.has(identity)) continue;
        seen.add(identity);
        cancelled();
        transfers++;
        try {
          const value = await managedRequestOperation({ ...requestLabels, operation: 'media', signal: controller.signal },
            () => consume(candidate));
          cancelled();
          return value;
        } catch (error) {
          cancelled();
          throwIfDownloadProxyFailed();
          if (error.code === RATE_LIMITED || isDownloadSourceRejection(error)) throw error;
          // Local storage/security failures cannot be repaired by trying a lower-quality video.
          const terminal = error?.path || error?.dest
            || /^(?:EACCES|EPERM|ENOSPC|EDQUOT|EROFS|EIO|ENOENT|EEXIST|ENOTDIR|EISDIR|EMFILE|ENFILE|EBUSY|ENAMETOOLONG|EMLINK|EFBIG|LOCAL_MEDIA_TOOL_ERROR|SECURITY_BLOCKED|ERR_WEB_MEDIA_ADDRESS)$/.test(error?.code);
          if (options.allowLowerQuality && terminal || (!recoverable(error) && !options.allowLowerQuality)) throw error;
          lastError = error;
          // A bad Web body changes source priority; retry lookup before giving up on App recovery.
          if (error?.code === 'MEDIA_DECODE_ERROR' && candidate.source !== 'web') decodeFailure = error;
          hongguo.markWebMediaFailure?.(candidate);
          if (transfers >= 4 && !options.allowLowerQuality) throw lastError;
        }
      }
      if (decodeFailure) throw decodeFailure;
    }
    throw lastError;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    options.cancelToken?.unsubscribe(abort);
  }
}

/** App CENC uses native FFmpeg for both senc and saiz/saio layouts. Never log key/args. */
async function decryptContentKeyFile(input, output, contentKey, { signal, cancelToken, cleanupOutput = () => fsp.unlink(output) } = {}) {
  if (typeof contentKey !== 'string' || !/^[a-f\d]{32}$/i.test(contentKey)) throw new Error('片源解密密钥格式无效');
  if (signal?.aborted) throw new Error('已取消媒体解密');
  cancelToken?.throwIfRequested();
  const executable = resolveFfmpeg('ffmpeg');
  if (!executable) throw new Error('未找到FFmpeg，无法准备该片源。请重新下载完整发行包并运行；若已自行安装 FFmpeg，请完全退出软件后重启再试');
  try {
    await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      const child = spawn(executable, ['-y', '-hide_banner', '-loglevel', 'error',
        '-decryption_key', contentKey, '-i', input, '-map', '0:v:0', '-map', '0:a?',
        '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', output],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: localMediaEnv() });
      let cancelled = false, killTimer;
      const abort = () => {
        if (cancelled) return;
        cancelled = true; child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 2000);
      };
      const cleanup = () => {
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', abort);
        cancelToken?.unsubscribe(abort);
      };
      // Discard native diagnostics: they may contain private input paths or key material.
      child.stderr.on('data', () => {});
      signal?.addEventListener('abort', abort, { once: true });
      cancelToken?.subscribe(abort);
      if (signal?.aborted || cancelToken?.reason) abort();
      child.once('error', () => { cleanup(); reject(new Error('无法启动FFmpeg')); });
      child.once('close', code => {
        cleanup();
        if (cancelled) reject(new Error('已取消媒体解密'));
        else if (code !== 0) reject(new Error(`媒体解密失败（FFmpeg 退出码 ${code}），请重新获取片源后重试`));
        else resolve();
      });
    });
    if (signal?.aborted) throw new Error('已取消媒体解密');
    cancelToken?.throwIfRequested();
    if ((await fsp.stat(output)).size === 0) throw new Error('媒体解密没有生成可用文件');
  } catch (error) {
    await cleanupOutput().catch(() => {});
    throw error;
  }
}

function conversionNotice(meta) {
  if (!meta?.fastConversion) return '';
  if (meta.hardwareFallbackReason === 'unavailable') return '显卡加速不可用，已回退CPU转换';
  if (meta.hardwareFallbackReason) return '显卡加速失败，已回退CPU转换';
  return meta.encoder && meta.encoder !== 'libx264' ? '正在使用显卡加速转换' : '';
}

/**
 * 把若干集加入下载队列（批量下载与播放器「下载本集」共用）。
 * 返回新建的任务数。
 */
async function enqueueEpisodes({ seriesId, seriesTitle, episodes, cover, quality, nasDestination, selectionDestination, indexDirectories,
  desktopBatchId, batchRun, trackMissingFiles = false, sourceChecked = false, mediaOnly = false, onAccepted, canCommit }) {
  if (!Array.isArray(episodes) || episodes.length === 0) return 0;
  const settings = getCurrentSettings();
  const publicEpisodeLimit = typeof seriesRegistry === 'undefined' ? null
    : seriesRegistry.find(item => String(item.series_id) === String(seriesId))?.web_accessible_episodes ?? null;
  const downloadQuality = normalizeDownloadQuality(quality ?? settings.download_quality);
  if (/^(xifan|hema|reelshort|dramabox|custom):/.test(String(seriesId)) && !sourceChecked) {
    const current = await managedRequestOperation({ operation: 'playback', batchId: desktopBatchId },
      () => hongguo.fetchEpisodeList(seriesId));
    episodes = episodes.map(requested => {
      const ep = current.episodes.find(item => item.vid === requested.vid && Number(item.vid_index) === Number(requested.vid_index));
      if (!ep) throw new Error('分集不属于所选来源，请重新打开剧集');
      if (ep.locked) throw new Error('该集已锁定，请在来源平台解锁');
      return ep;
    });
  } else if (!sourceChecked && episodes.some(ep => /^(xifan|hema|reelshort|dramabox|custom):/.test(String(ep.vid)))) {
    throw new Error('剧集来源不匹配');
  }
  const indices = new Set(), ids = new Set();
  for (const episode of episodes) {
    const index = Number(episode?.vid_index), id = String(episode?.vid ?? '');
    if (!id.trim() || !Number.isSafeInteger(index) || index < 1 || indices.has(index) || ids.has(id)
      || episode.series_id != null && String(episode.series_id) !== String(seriesId)) throw new Error('分集编号无效、重复或不属于本剧');
    indices.add(index);
    ids.add(id);
  }

  const root = path.resolve(selectionDestination?.root || String(settings.root || '').trim() || app.getPath('downloads'));
  const cleanSeriesTitle = sanitizeFolderName(seriesTitle) || '红果短剧';
  const keyFor = episode => JSON.stringify([String(episode.vid), Number(episode.vid_index)]);
  const episodeIndex = () => new Map(downloadTasks.filter(task => String(task.hongguoInfo?.series_id) === String(seriesId)
    && (!selectionDestination || task.savePath && pathInside(root, task.savePath)))
    .map(task => [keyFor(task.hongguoInfo), task]));
  let knownTasks = episodeIndex();
  const findTask = episode => knownTasks.get(keyFor(episode));
  const sameBatchRun = task => task.desktopBatchId === desktopBatchId && task.desktopBatchRun === batchRun;
  const parked = task => (task.resumeAfterRestart) && task.status !== 'completed'
    && normalizeDownloadQuality(task.downloadQuality) === downloadQuality;
  const replayed = task => batchRun && task && (sameBatchRun(task)
    || task.status === 'failed' && task.retryAt);
  const candidates = localEpisodeCandidates(indexDirectories || selectionBatch.indexSelectionDirectories(root),
    { ...settings, root }, seriesId, cleanSeriesTitle);
  const episodeFilename = episode => nasDestination ? nasEpisodeFilename(nasDestination, episode)
    : selectionDestination ? selectionEpisodeFilename(episode.vid_index, episode.vid)
      : uniqueEpisodeFilename(settings, cleanSeriesTitle, episode);
  // Validate duplicate quality before changing the queue or files. Never replace a user's file.
  const nasReady = new Set();
  for (const ep of episodes) {
    const dup = findTask(ep);
    if (replayed(dup)) continue;
    if (dup && ['pending', 'downloading'].includes(dup.status) && normalizeDownloadQuality(dup.downloadQuality) !== downloadQuality) {
      throw new Error('同一集已有其他清晰度的下载任务，请先停止该任务再重新选择');
    }
    if (dup?.status === 'completed' && hasCompleteTaskFile(dup)) {
      dup.actualQuality = await verifyDownloadQuality(dup.savePath, downloadQuality, true);
    }
    if (nasDestination) {
      const finalPath = path.join(nasDestination.directory, nasEpisodeFilename(nasDestination, ep));
      if (dup && (dup.status === 'downloading' || runningDownloads.has(dup.id)) && dup.savePath !== finalPath)
        throw new Error('该剧正在下载到其他位置，请先暂停下载，再选择新的保存文件夹');
      if (localEpisodePathConflict(finalPath, seriesId, ep))
        throw new Error('所选目录的视频路径与其他分集冲突，未覆盖已有文件');
      const target = await inspectNasEpisode(nasDestination, ep);
      if (target.status === 'existing') {
        await verifyDownloadQuality(target.path, downloadQuality, true);
        nasReady.add(String(ep.vid));
      } else if (dup?.status === 'completed' && hasCompleteTaskFile(dup)) {
        await copyNasEpisode(dup, nasDestination);
        nasReady.add(String(ep.vid));
      } else if (target.status === 'conflict') throw new Error('所选目录已有无法确认的同名视频，未覆盖，请检查后重试');
      else if (!dup || !isTaskInFlight(dup)) {
        const local = await reusableLocalEpisode(candidates(ep), seriesId, ep, downloadQuality);
        if (local) {
          await copyNasEpisode({ savePath: local.savePath, hongguoInfo: { ...ep, series_id: seriesId } }, nasDestination);
          nasReady.add(String(ep.vid));
        }
      }
    }
  }
  // No await follows this check until queue persistence, so active runs cannot be retargeted midway.
  if (nasDestination && episodes.some(ep => downloadTasks.some(task => taskMatchesEpisode(task, seriesId, ep) &&
      (task.status === 'downloading' || runningDownloads.has(task.id)) && task.savePath !== path.join(nasDestination.directory, nasEpisodeFilename(nasDestination, ep)))))
    throw new Error('该剧正在下载到其他位置，请先暂停下载，再选择新的保存文件夹');
  const downloadDir = nasDestination ? nasDestination.directory : selectionDestination
    ? selectionBatch.createSelectionDirectory(selectionDestination.root,
      selectionSeriesDirectory(selectionDestination, seriesId))
    : seriesDownloadDir(root, seriesId, cleanSeriesTitle);
  if (!nasDestination && !selectionDestination) fs.mkdirSync(downloadDir, { recursive: true });
  const directoryIdentity = nasDestination ? null : readDirectoryIdentity(downloadDir);
  const localReady = new Map();
  if (!nasDestination) {
    for (const episode of episodes) {
      const existing = findTask(episode);
      if (existing && (replayed(existing) || existing.nasDestination || isTaskInFlight(existing) || hasPendingTemporaries(existing)
        || existing.status === 'completed' && hasCompleteTaskFile(existing))) continue;
      const file = path.join(directoryIdentity.directory, episodeFilename(episode));
      const paths = [{ file, classified: !!selectionDestination }, ...candidates(episode).filter(candidate => candidate.file !== file)];
      const ready = await reusableLocalEpisode(paths, seriesId, episode, downloadQuality, file);
      if (ready) localReady.set(String(episode.vid), ready);
    }
  }
  let metadataWarning = '';
  if (!mediaOnly && !nasDestination && settings.download_metadata === true) {
    try {
      const entry = seriesRegistry.find(item => String(item.series_id) === String(seriesId));
      const result = await prepareNasExport({ root: downloadDir, folderName: cleanSeriesTitle,
        series: entry || { series_id: seriesId, series_title: seriesTitle, cover: cover || episodes[0]?.cover || '' } });
      metadataWarning = result.warnings.join('；');
    } catch (_) { metadataWarning = '整剧封面或简介未能保存，视频下载不受影响；检查目录后可重新提交补齐'; }
  }

  if (directoryIdentity) validateDirectoryIdentity(directoryIdentity, path.join(downloadDir, 'directory-check'));
  knownTasks = episodeIndex();
  for (const episode of episodes) {
    const current = findTask(episode);
    if (replayed(current)) continue;
    if (current && ['pending', 'downloading'].includes(current.status) && normalizeDownloadQuality(current.downloadQuality) !== downloadQuality)
      throw new Error('同一集已有其他清晰度的下载任务，请先停止该任务再重新选择');
    const ready = localReady.get(String(episode.vid));
    const file = ready?.savePath || path.join(downloadDir, episodeFilename(episode));
    if (ready) {
      validateDirectoryIdentity(ready.directoryIdentity, file);
      if (!fileIdentityMatches(ready.fileIdentity, file)) throw new Error('验证期间本地文件已变化，请重试');
    }
    if ((!current || ready || nasDestination || selectionDestination) && localEpisodePathConflict(file, seriesId, episode)) {
      throw new Error('下载路径与其他分集冲突，未覆盖已有文件');
    }
  }
  if (canCommit && !canCommit()) throw new Error('批次已暂停');
  const batchId = 'hongguobatch_' + randomUUID();
  const firstCover = cover || (episodes[0] && episodes[0].cover) || '';

  const batchInfo = {
    batchId,
    platform: 'hongguo',
    nickname: `《${cleanSeriesTitle}》`,
    avatar: firstCover,
    totalCount: episodes.length,
    createTime: Date.now(),
  };

  let created = 0;
  const changedTasks = [], newTasks = [], accepted = [];
  const previousQueue = downloadQueue.slice();
  for (const ep of episodes) {
    const epIndexStr = String(ep.vid_index).padStart(3, '0');
    const filename = episodeFilename(ep);
    const finalPath = path.join(downloadDir, filename);
    const ready = localReady.get(String(ep.vid));

    // 已有同一集在队列/已完成，避免重复建任务
    const dup = findTask(ep);
    if (dup) {
      if (replayed(dup) || batchRun && (isTaskInFlight(dup) || parked(dup))) {
        accepted.push({ taskId: dup.id, kind: sameBatchRun(dup) ? dup.desktopBatchAdmission || 'shared' : 'shared' });
        continue;
      }
      if (batchRun && dup.status === 'completed' && hasCompleteTaskFile(dup)) {
        accepted.push({ taskId: dup.id, kind: 'existing' });
        continue;
      }
      const wasMissing = trackMissingFiles && dup.status === 'completed' && dup.savePath && !fs.existsSync(dup.savePath);
      changedTasks.push({ task: dup, previous: { ...dup, hongguoInfo: { ...dup.hongguoInfo } } });
      if (desktopBatchId) { dup.desktopBatchId = desktopBatchId; dup.desktopBatchRun = batchRun; }
      dup.mediaOnly = mediaOnly;
      if (mediaOnly) delete dup.metadata;
      if (dup.hongguoInfo) {
        dup.hongguoInfo.content_type = ep.content_type || '';
        dup.hongguoInfo.web_available = ep.web_available ?? null;
        dup.hongguoInfo.web_accessible_episodes = publicEpisodeLimit;
      }
      if (!nasDestination) dup.metadataWarning = metadataWarning;
      if (!nasDestination && !dup.nasDestination && !dup.directoryIdentity && typeof dup.savePath === 'string' && fs.existsSync(path.dirname(dup.savePath)))
        dup.directoryIdentity = readDirectoryIdentity(path.dirname(dup.savePath));
      if (nasDestination) {
        Object.assign(dup, { savePath: finalPath, customDir: downloadDir, filename, nasDestination, downloadQuality, nasWarning: '', pathConflict: false });
        delete dup.nasTargets;
        if (nasReady.has(String(ep.vid)) && dup.status !== 'downloading' && !runningDownloads.has(dup.id)) {
          Object.assign(dup, { status: 'completed', progress: 100, endTime: Date.now(), fileIdentity: readFileIdentity(finalPath) });
          delete dup.error;
          downloadQueue = downloadQueue.filter(task => task !== dup);
        }
      }
      if ((selectionDestination || ready) && !dup.nasDestination && !isTaskInFlight(dup) && !hasPendingTemporaries(dup)
        && !(dup.status === 'completed' && hasCompleteTaskFile(dup))) {
        Object.assign(dup, { savePath: finalPath, customDir: downloadDir, filename, directoryIdentity,
          classifiedDownload: !!selectionDestination, pathConflict: false });
        delete dup.fileIdentity;
        if (ready) {
          Object.assign(dup, ready, { status: 'completed', progress: 100, endTime: Date.now(), downloadQuality });
          if (!mediaOnly) dup.metadata = { status: 'pending' };
          delete dup.error;
          clearSourceRetry(dup);
        }
      }
      // 已停止或失败的重新入队
      if (dup.status === 'stopped' || dup.status === 'failed' || (dup.status === 'completed' && !hasCompleteTaskFile(dup))) {
        if ((batchRun) && (dup.status === 'completed' || !dup.downloadAttempt
          || normalizeDownloadQuality(dup.downloadQuality) !== downloadQuality)) dup.downloadAttempt = randomUUID();
        delete dup.resumeAfterRestart;
        delete dup.resumeRetryAt;
        repairTaskDestination(dup);
        dup.status = 'pending';
        dup.cancelled = false;
        dup.progress = 0;
        dup.receivedBytes = 0;
        dup.totalBytes = 0;
        dup.downloadQuality = downloadQuality;
        delete dup.actualQuality;
        delete dup.error;
        if (!downloadQueue.some((t) => t.id === dup.id)) downloadQueue.push(dup);
        created++;
      }
      const kind = dup.status === 'completed' ? 'existing' : wasMissing ? 'repair' : 'download';
      if (batchRun) {
        dup.desktopBatchAdmission = kind;
        delete dup.desktopBatchResult;
      }
      accepted.push({ taskId: dup.id, kind });
      continue;
    }

    const localComplete = ready || nasReady.has(String(ep.vid));
    const kind = localComplete ? 'existing' : 'download';
    const task = {
      id: randomUUID(),
      batchId,
      batchInfo,
      ...(desktopBatchId ? { desktopBatchId } : {}),
      ...(batchRun ? { desktopBatchRun: batchRun, desktopBatchAdmission: kind } : {}),
      ...(batchRun ? { downloadAttempt: randomUUID() } : {}),
      savePath: finalPath,
      customDir: downloadDir,
      title: `《${cleanSeriesTitle}》第${epIndexStr}集${ep.title ? ' ' + ep.title : ''}`,
      filename,
      platform: 'hongguo',
      type: 'hongguo',
      downloadQuality,
      ...(metadataWarning ? { metadataWarning } : {}),
      ...(nasDestination ? { nasDestination } : {}),
      ...(selectionDestination ? { classifiedDownload: true } : {}),
      ...(directoryIdentity ? { directoryIdentity } : {}),
      status: localComplete ? 'completed' : 'pending',
      ...(mediaOnly ? { mediaOnly: true } : localComplete ? { metadata: { status: 'pending' } } : {}),
      progress: localComplete ? 100 : 0,
      ...(ready ? { ...ready, endTime: Date.now() } : {}),
      ...(nasReady.has(String(ep.vid)) ? { endTime: Date.now(), fileIdentity: readFileIdentity(finalPath) } : {}),
      receivedBytes: 0,
      totalBytes: 0,
      startTime: Date.now(),
      videoInfo: {
        author: cleanSeriesTitle,
        title: `《${cleanSeriesTitle}》第${epIndexStr}集`,
        cover: ep.cover || firstCover,
        aweme_id: ep.vid,
      },
      hongguoInfo: {
        vid: ep.vid,
        series_id: seriesId,
        series_title: cleanSeriesTitle,
        vid_index: ep.vid_index,
        ep_title: ep.title,
        content_type: ep.content_type || '',
        web_available: ep.web_available ?? null,
        web_accessible_episodes: publicEpisodeLimit,
      },
    };

    downloadTasks.unshift(task);
    knownTasks.set(keyFor(ep), task);
    accepted.push({ taskId: task.id, kind });
    newTasks.push(task);
    if (task.status === 'pending') downloadQueue.push(task);
    if (task.status === 'pending') created++;
  }

  const changes = [...newTasks, ...changedTasks.map(({ task }) => task)];
  try {
    if (changes.length) saveDownloadTasks(changes, [], changes.filter(task => task.status === 'completed').map(task => mediaArtifact(task)).filter(Boolean));
  }
  catch (error) {
    // An unpersisted submission must not start later through another queue action.
    downloadTasks = downloadTasks.filter(task => task.batchId !== batchId);
    restoreQueueTasks({ snapshots: changedTasks, previousQueue });
    throw error;
  }
  if (selectionDestination) {
    for (const task of [...newTasks, ...changedTasks.map(({ task }) => task)]) {
      if (task.status !== 'completed') continue;
      logRankEpisode(task, '复用本地视频');
      queueAutomaticMetadata(task);
    }
  }
  onAccepted?.(accepted);
  pumpQueue();
  return created;
}

const selectionBatch = require('./src/native/selection-batch');

const SELECTION_SOURCE_FOLDERS = { hongguo: '红果', xifan: '西饭', hema: '河马' };

let lastDownloadDirectoryIndex;

function recentDownloadDirectoryIndex(root) {
  if (lastDownloadDirectoryIndex?.root !== root || lastDownloadDirectoryIndex.expires <= Date.now()) {
    lastDownloadDirectoryIndex = { root, expires: Date.now() + 15000, lookup: selectionBatch.indexSelectionDirectories(root) };
  }
  return lastDownloadDirectoryIndex.lookup;
}

function selectionEpisodeFilename(index, vid) {
  if (vid === undefined) return `第${String(index).padStart(3, '0')}集.mp4`;
  const filename = idEpisodeFilename(index, vid);
  if (!filename) throw new Error('分集编号无效');
  return filename;
}

function selectionSeriesDirectory(destination, seriesId) {
  if (destination.flatOutput) {
    const directory = downloadIdName(seriesId);
    if (!directory) throw new Error('节目编号无效');
    return path.join(destination.root, directory);
  }
  const source = SELECTION_SOURCE_FOLDERS[destination.source];
  if (!source) throw new Error('选剧清单的来源无效');
  const rankDirectory = rankSeriesDirectory(destination.root, seriesId);
  if (rankDirectory) return rankDirectory;
  const category = sanitizeFolderName(destination.category) || '未分类';
  const genre = sanitizeFolderName(destination.genre);
  const directoryName = downloadIdName(seriesId);
  if (!directoryName) throw new Error('节目编号无效');
  return path.join(destination.root, source, category, genre, directoryName);
}

function taskMatchesEpisode(task, seriesId, episode) {
  const taskIndex = Number(task.hongguoInfo?.vid_index), episodeIndex = Number(episode?.vid_index);
  return String(task.hongguoInfo?.series_id) === String(seriesId)
    && String(task.hongguoInfo?.vid) === String(episode?.vid)
    && Object.is(taskIndex, episodeIndex);
}

function localEpisodeCandidates(indexDirectories, settings, seriesId, title) {
  const rankDirectory = rankSeriesDirectory(settings.root, seriesId);
  if (rankDirectory) return episode => [{
    file: path.join(rankDirectory, selectionEpisodeFilename(episode.vid_index, episode.vid)), classified: true,
  }];
  const source = /^\d+$/.test(String(seriesId)) ? 'hongguo' : String(seriesId).split(':')[0];
  const classified = SELECTION_SOURCE_FOLDERS[source];
  const groups = [
    ...(classified ? indexDirectories(classified, String(seriesId)).map(directory => ({ directory, classified: true })) : []),
    ...indexDirectories(ordinarySourceFolder(seriesId), String(seriesId), false).map(directory => ({ directory, classified: false })),
  ];
  const formats = new Set([settings.name_format, '剧名 集数', '剧名 集数 标题', '剧名']);
  return episode => groups.flatMap(group => {
    if (group.classified) {
      const vid = path.basename(group.directory) === downloadIdName(seriesId) ? episode.vid : undefined;
      return [{ file: path.join(group.directory, selectionEpisodeFilename(episode.vid_index, vid)), classified: true }];
    }
    const names = new Set();
    const folderTitle = path.basename(group.directory).slice(0, -13);
    for (const seriesTitle of new Set([title, folderTitle])) {
      for (const name_format of formats) names.add(uniqueEpisodeFilename({ name_format }, seriesTitle, episode));
    }
    const suffix = createHash('sha256').update(String(episode.vid)).digest('hex').slice(0, 8);
    return [...names].flatMap(name => [name, name.replace(/\.mp4$/, `-${suffix}.mp4`)])
      .map(name => ({ file: path.join(group.directory, name), classified: false }));
  });
}

function localEpisodePathConflict(file, seriesId, episode) {
  return downloadTasks.some(task => task.savePath === file && !taskMatchesEpisode(task, seriesId, episode));
}

async function reusableLocalEpisode(candidates, seriesId, episode, quality, primary) {
  for (const { file, classified } of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      if (localEpisodePathConflict(file, seriesId, episode) || !isRegularFile(file) || fs.statSync(file).size <= 1024 * 100)
        throw new Error('已有同名视频无法确认属于本集，已保留原文件');
      const directory = path.dirname(file);
      const idNamed = isIdNamedEpisode(file, seriesId, episode.vid, episode.vid_index);
      const directoryIdentity = readDirectoryIdentity(directory);
      if (directoryIdentity.directory !== directory) throw new Error('原下载目录已变化，请重新核对');
      validateDirectoryIdentity(directoryIdentity, file);
      const fileIdentity = readFileIdentity(file);
      const actualQuality = await verifyDownloadQuality(file, quality, true, idNamed);
      validateDirectoryIdentity(directoryIdentity, file);
      if (!fileIdentityMatches(fileIdentity, file) || localEpisodePathConflict(file, seriesId, episode))
        throw new Error('验证期间本地文件已变化，请重试');
      return { fileIdentity, actualQuality, savePath: file, customDir: directory,
        filename: path.basename(file), directoryIdentity, classifiedDownload: classified };
    } catch (error) {
      if (file === primary || error.code === 'LOCAL_MEDIA_TOOL_ERROR') throw error;
    }
  }
  return null;
}

async function classifyBatchItem(item, detail) {
  if (item.category !== '未分类' && !item.needsCategoryLookup) return item;
  const { classifySearchSelection } = await import('./src/native/selection-model.mjs');
  const knownType = item.needsCategoryLookup ? item.category : '';
  const base = { tags: detail.tags, content_type: item.contentType || detail.content_type };
  let classification = classifySearchSelection(item.source, base, knownType);
  if (item.source === 'hongguo' && (classification.category === '未分类' || knownType && !classification.genre)) {
    const publicDetails = await require('./src/native/public-details').fetchPublicDetails(item.seriesId, '', { metadata: false });
    classification = classifySearchSelection(item.source, { ...base, tags: publicDetails.tags }, knownType);
  }
  return { ...classification, needsCategoryLookup: !!knownType && !classification.genre };
}

const BATCH_QUEUE_BUFFER = 160;

let batchRunner = null;

let batchClosing = false;

let batchRunnerError = '';

const pausedDownloadBatches = new Set();

const serviceHeldTasks = new Set();

function batchTaskHeld(task) {
  return serviceHeldTasks.has(task.id);
}

function releaseServiceTasks(tasks) {
  const released = tasks.filter(task => !batchTaskHeld(task) && !runningDownloads.has(task.id)
    && task.status !== 'completed' && task.resumeAfterRestart);
  if (released.length) {
    const snapshot = snapshotQueueTasks(released);
    const queued = new Set(downloadQueue.map(task => task.id));
    for (const task of released) {
      const next = restartDownloadTask(task);
      delete task.resumeAfterRestart;
      delete task.resumeRetryAt;
      Object.assign(task, next);
      if (task.status === 'pending' && !queued.has(task.id)) downloadQueue.push(task);
    }
    try { saveDownloadTasks(released); }
    catch (error) { restoreQueueTasks(snapshot); throw error; }
  }
  for (const task of tasks) if (!batchTaskHeld(task) && task.status === 'failed' && task.retryAt
    && !sourceRetryTimers.has(task.id)) armSourceRetry(task);
}

function refreshServiceTaskHolds(state, tasks, { stop = false, restore = true } = {}) {
  const jobs = new Map();
  const readJob = id => {
    if (!jobs.has(id)) jobs.set(id, id ? state.getBatch(id) : null);
    return jobs.get(id);
  };
  const stopping = new Set();
  for (const task of tasks) {
    const consumers = state.taskConsumers(task).map(readJob).filter(Boolean);
    const held = task.status !== 'completed' && consumers.length > 0 && consumers.every(job =>
      job.cancelledAt != null || job.paused || pausedDownloadBatches.has(job.id));
    if (held) {
      serviceHeldTasks.add(task.id);
      if (stop) stopping.add(task.id);
    } else serviceHeldTasks.delete(task.id);
  }
  const count = stopping.size ? pauseAllTasks(task => stopping.has(task.id), true) : 0;
  if (restore) releaseServiceTasks(tasks);
  return count;
}

function batchAdmissionCapacity() {
  return Math.max(0, BATCH_QUEUE_BUFFER - downloadQueue.filter(task => !batchTaskHeld(task)).length - runningDownloads.size);
}

function pauseBatchForDisk(id, failedTask) {
  const state = store.getDownloadState();
  if (!state?.getBatch(id)) return;
  const tasks = indexDurableBatchTasks();
  const related = new Set();
  for (const batchId of state.taskConsumers(failedTask)) {
    const current = state.getBatch(batchId);
    if (!current || current.cancelledAt || current.paused) continue;
    if (current.origin?.type === 'outputs') continue;
    failedTask.resumeAfterRestart = true;
    pausedDownloadBatches.add(batchId);
    try { state.saveBatch({ ...current, paused: true, controlRevision: (current.controlRevision || 0) + 1,
      error: '下载盘空间不足，腾出空间后继续批次。' }); }
    catch (_) { /* The runtime hold also protects the queue. */ }
    for (const task of durableBatchTasks(state, current, tasks.byId, tasks.own)) related.add(task);
  }
  try { refreshServiceTaskHolds(state, [...related], { stop: true, restore: false }); }
  catch (_) { /* The storage error is already reported by the worker. */ }
}

function batchDetail(detail, classification) {
  return {
    series_id: String(detail.series_id), series_title: detail.series_title, cover: detail.cover, total: detail.total,
    episode_count: detail.episode_count, content_type: detail.content_type, web_accessible_episodes: detail.web_accessible_episodes,
    tags: detail.tags, completion_status: detail.completion_status,
    classification,
    ...(detail.metadataOnly && { metadataOnly: true }),
    episodes: (detail.episodes || []).map(ep => ({
      vid: ep.vid, vid_index: ep.vid_index, series_id: ep.series_id, title: ep.title, cover: ep.cover,
      locked: ep.locked, content_type: ep.content_type, web_available: ep.web_available,
    })),
  };
}

function planSeriesOutputs(state, job, item, detail) {
  const selection = job.origin.selection?.[item.seriesId];
  const types = outputTaskTypes(job.origin, item.seriesId);
  const parts = types.filter(type => type !== 'media').map(partForType);
  const { available } = selectionBatch.readEpisodeDirectory(detail, item.seriesId);
  const selected = (kind, episode) => !selection || selection[kind].some(
    item => item.episodeId === String(episode.vid) && item.index === Number(episode.vid_index));
  const media = types.includes('media') ? available.filter(episode => selected('media', episode)) : [];
  const metadata = parts.length ? available.filter(episode => selected('metadata', episode)) : [];
  const expected = new Set(metadata.map(episode => String(episode.vid)));
  const missingByType = {};
  for (const target of selection?.metadata || []) {
    if (expected.has(target.episodeId)) continue;
    for (const part of target.parts || METADATA_PARTS) {
      const kind = artifactKind(part);
      missingByType[kind] = (missingByType[kind] || 0) + 1;
    }
  }
  const metadataWork = [
    ...(types.includes('metadata') && (!selection || selection.seriesMetadata)
      ? [{ source: item.source, episodeId: '', refresh: !!selection?.refreshSeries }] : []),
    ...metadata.map(episode => {
      const episodeId = String(episode.vid);
      const target = selection?.metadata.find(item => item.episodeId === episodeId);
      return { source: item.source, episodeId, episode, refresh: !!target?.refresh, parts: target?.parts ? parts.filter(part => target.parts.includes(part)) : parts, resumeBatch: job.origin.resumeBatch };
    }),
  ];
  const admission = batchDetail({ ...detail, episodes: media.length ? media : detail.episodes, metadataOnly: !media.length }, item);
  state.planOutputs(job.id, item.seriesId, { detail: batchDetail(detail, item), admission, mediaTotal: media.length,
    metadataTotal: metadata.length, mediaChanged: selection ? selection.media.length - media.length : 0,
    metadataChanged: selection ? selection.metadata.length - metadata.length : 0, missingByType }, metadataWork);
  outputMetadataWorker?.wake();
  return admission;
}

function startDownloadBatchRunner(state) {
  if (!state) return;
  for (const job of state.listBatches()) if (job.paused) pausedDownloadBatches.add(job.id);
  batchRunner = require('./src/native/batch-runner').createBatchRunner({
    state,
    canWork: () => !batchClosing && !quitCleanup && !proxyStartupFallback && !storageError && !batchRunnerError,
    capacity: batchAdmissionCapacity,
    isTemporary: error => /超时|连接中断|暂不可用|网络错误|timeout|ECONNRESET|ENETUNREACH/i.test(String(error?.message)),
    readPage: (job, page) => managedRequestOperation({ batchId: job.id, operation: 'catalog' }, async () => {
      if (job.scan) return readServiceCategoryPage(job.origin.request, page);
      const { source, category, genre } = job.locator;
      const result = await browseListForOptions({ source, category, genre, page, forceRefresh: source === 'hongguo' || page === 1,
        ...(source === 'hongguo' ? { catalogChannel: 'web' } : {}) });
      const { readSelectionCategoryPage } = await import('./src/native/category-selection.mjs');
      return readSelectionCategoryPage(page, result, job.locator);
    }),
    readDetail: (item, job, stillCurrent) => managedRequestOperation({ batchId: job.id, operation: 'episodes' }, async () => {
      if (item.source !== 'hongguo' && getCurrentSettings().builtin_sources?.[item.source] === false)
        throw new Error('此来源已关闭，可在设置中重新开启');
      if (job.origin?.type === 'outputs') {
        const existing = state.outputPlan(job.id, item.seriesId);
        if (existing) return existing.admission;
      }
      const detail = await hongguo.fetchEpisodeList(item.seriesId, { contentType: item.contentType, force: true });
      if (!stillCurrent()) return detail;
      if (job.origin?.kind === 'service') {
        selectionBatch.readEpisodeDirectory(detail, item.seriesId);
        upsertSeriesRegistry(detail);
      }
      if (job.origin?.type === 'outputs') return planSeriesOutputs(state, job, item, detail);
      const classification = await classifyBatchItem(item, detail);
      const shaped = batchDetail(detail, classification);
      if (job.origin.metadataIndependent && stillCurrent()) {
        const directory = selectionSeriesDirectory({ root: job.root, source: item.source, ...classification,
          flatOutput: job.origin.flatOutput }, item.seriesId);
        const { available } = selectionBatch.readEpisodeDirectory(detail, item.seriesId);
        const confirmed = state.confirmedItem(job.id, item.seriesId);
        const selected = confirmed && confirmed.id === job.appliedPreviewId ? new Map(confirmed.episodes) : null;
        const common = { source: item.source, directory, legacy: true };
        state.enqueueMetadata(job.id, item.seriesId, [
          { ...common, episodeId: '', detail: shaped },
          ...available.filter(ep => !selected || selected.get(String(ep.vid)) === Number(ep.vid_index))
            .map(episode => ({ ...common, episodeId: String(episode.vid), episode })),
        ]);
        outputMetadataWorker?.wake();
      }
      return shaped;
    }),
    episodeDirectory(detail, seriesId) {
      const directory = selectionBatch.readEpisodeDirectory(detail, seriesId);
      return detail.metadataOnly ? { ...directory, available: [] } : directory;
    },
    inspect: (job, item, stillCurrent) => managedRequestOperation({ batchId: job.id, operation: 'episodes' },
      () => job.origin.type === 'outputs' ? inspectOutputUpdate(state, job, item, stillCurrent)
        : inspectServiceUpdate(state, job, item, stillCurrent)),
    async admit(job, entry, episodes, stillCurrent) {
      const { item, detail, offset } = entry;
      if (item.source !== 'hongguo' && getCurrentSettings().builtin_sources?.[item.source] === false)
        throw new Error('此来源已关闭，可在设置中重新开启');
      if (!stillCurrent()) throw new Error('批次已暂停');
      const admissions = [], artifacts = [];
      const conflicted = pathConflicts(downloadTasks);
      const completed = new Map(downloadTasks.filter(task => task.status === 'completed' && String(task.hongguoInfo?.series_id) === item.seriesId
        && task.savePath && pathInside(job.root, task.savePath))
        .map(task => [String(task.hongguoInfo.vid), task]));
      const remaining = episodes.filter(episode => {
        state.checkedArtifact(job.root, item.source, item.seriesId, String(episode.vid), 'media', Number(episode.vid_index));
        const existing = completed.get(String(episode.vid));
        const meetsQuality = job.quality === 'auto' || Number.parseInt(existing?.actualQuality, 10) >= Number.parseInt(job.quality, 10);
        if (existing && meetsQuality && taskMatchesEpisode(existing, item.seriesId, episode) && hasCompleteTaskFile(existing, conflicted)) {
          admissions.push({ taskId: existing.id, kind: existing.desktopBatchId === job.id && existing.desktopBatchRun === job.run
            ? existing.desktopBatchAdmission || 'existing' : 'existing' });
          const artifact = mediaArtifact(existing);
          if (artifact) artifacts.push(artifact);
          if (job.origin.type !== 'outputs' && !job.origin.metadataIndependent) queueDownloadMetadata(existing, conflicted, true, job.id);
          return false;
        }
        return true;
      });
      const classification = detail.classification || item;
      try {
        if (offset === 0 && job.origin?.kind !== 'service') upsertSeriesRegistry(detail);
        const count = await enqueueEpisodes({ seriesId: item.seriesId, seriesTitle: detail.series_title || item.title,
          cover: detail.cover, episodes: remaining, quality: job.quality, indexDirectories: recentDownloadDirectoryIndex(job.root),
          selectionDestination: { root: job.root, source: item.source, category: classification.category, genre: classification.genre,
            flatOutput: job.origin.flatOutput },
          mediaOnly: job.origin.type === 'outputs' || !!job.origin.metadataIndependent, sourceChecked: true, desktopBatchId: job.id, batchRun: job.run, trackMissingFiles: !!job.update, canCommit: stillCurrent,
          onAccepted: records => admissions.push(...records) });
        return { taskIds: admissions.map(({ taskId }) => taskId), count, admissions, artifacts };
      } catch (error) {
        if (storageError?.error) throw Object.assign(new Error(storageError.error), { code: 'BATCH_STORAGE_ERROR' });
        throw error;
      }
    },
    onAdmitted(_job, taskIds) {
      const held = new Set(taskIds.filter(id => serviceHeldTasks.has(id)));
      if (!held.size) return;
      try { refreshServiceTaskHolds(state, downloadTasks.filter(task => held.has(task.id))); }
      catch (_) { /* The existing storage error keeps the worker paused. */ }
      pumpQueue();
    },
    onChange() {
      outputMetadataWorker?.wake();
      for (const job of state.listBatches()) {
        if (!job.paused || pausedDownloadBatches.has(job.id)) continue;
        pausedDownloadBatches.add(job.id);
        {
          const { byId, own } = indexDurableBatchTasks();
          try { refreshServiceTaskHolds(state, durableBatchTasks(state, job, byId, own), { stop: true }); } catch (_) {}
        }
      }

    },
    onFailure(error) {
      batchRunnerError = safeErrorText(error?.message || error);

    },
  });
}

function persistSelectionBatch(plan, locator, origin, id = randomUUID()) {
  const state = store.getDownloadState();
  const { root, quality, rows } = plan.summary;
  const label = rows.length === 1 ? rows[0].title : '批量下载';
  const job = { id, label, root, quality, locator, origin, createdAt: Date.now(), run: randomUUID(), phase: 'submit',
    paused: false, admitted: 0, revision: 1, trackEpisodes: true };
  const known = new Map(plan.plans.map(entry => [entry.row.seriesId, entry]));
  state.createBatch(job, rows.map(row => {
    const { detail, destination } = known.get(row.seriesId) || {};
    const item = { seriesId: row.seriesId, source: row.source, title: row.title, category: row.category, genre: row.genre,
      contentType: row.contentType, needsCategoryLookup: row.needsCategoryLookup };
    return { item, ...(detail ? { detail: batchDetail(detail, destination) } : {}) };
  }));

  batchRunner?.wake();
  return { success: true, batchId: id, deferred: true, rows: [], remaining: rows.length };
}

function durableBatchTasks(state, job, tasksById, ownTasks) {
  const attached = new Set(state.taskIds(job.id));
  for (const task of ownTasks.get(job.id) || []) attached.add(task.id);
  return [...attached].map(id => tasksById.get(id)).filter(Boolean);
}

function hasHistoricalCompletion(state, batchId, completed, task) {
  return completed.has(task.id) && !state.taskConsumers(task).includes(batchId);
}

function indexDurableBatchTasks() {
  const byId = new Map(), own = new Map();
  for (const task of downloadTasks) {
    byId.set(task.id, task);
    if (!task.desktopBatchId) continue;
    const rows = own.get(task.desktopBatchId) || [];
    rows.push(task);
    own.set(task.desktopBatchId, rows);
  }
  return { byId, own };
}

function serviceHongguoCategory(category, genre) {
  const entry = BROWSE_CATEGORIES.find(item => item.slug === category && item.slug !== 'comic');
  return entry && !(entry.group === 'rank' && genre) ? entry : null;
}

async function readServiceCategoryPage({ source, category, genre }, page) {
  const hongguoCategory = source === 'hongguo' && serviceHongguoCategory(category, genre);
  const result = await browseListForOptions({ source, category, genre: source === 'hongguo' ? genre : category,
    page, catalogChannel: 'web' });
  if (!result.success && /题材无效/.test(result.error)) {
    throw Object.assign(new Error('来源没有该分类或题材'), { code: 'INVALID_CATALOG' });
  }
  const genres = result.genres || [];
  const filtered = genres.find(item => item.slug === (source === 'hongguo' ? genre : category));
  const locator = { source, categoryLabel: hongguoCategory?.label || filtered?.label || (category === '0' ? '全部' : category),
    genreLabel: source === 'hongguo' && genre ? filtered?.label || genre : '',
    ranking: hongguoCategory?.group === 'rank' ? category : '' };
  const { readSelectionCategoryPage } = await import('./src/native/category-selection.mjs');
  const data = readSelectionCategoryPage(page, result, locator);
  return { ...data, genres, total: result.total > 0 ? result.total : null,
    totalPages: result.totalPages > 0 ? result.totalPages : null };
}

function serviceUpdateCounts() {
  return { new: 0, missing: 0, existing: 0, queued: 0, downloading: 0, failed: 0, locked: 0, pending: 0 };
}

async function inspectServiceUpdate(state, job, item, stillCurrent) {
  const { seriesId } = item;
  const detail = await hongguo.fetchEpisodeList(seriesId, { force: true, contentType: item.contentType });
  const { available, locked } = selectionBatch.readEpisodeDirectory(detail, seriesId);
  if (!stillCurrent()) return;
  const classification = await classifyBatchItem(item, detail);
  const title = detail.series_title || item.title;
  const directory = selectionSeriesDirectory({ root: job.root, source: item.source, ...classification, flatOutput: job.origin.flatOutput }, seriesId);
  const candidates = localEpisodeCandidates(recentDownloadDirectoryIndex(job.root),
    { ...getCurrentSettings(), root: job.root }, seriesId, title);
  const tasks = new Map(downloadTasks.filter(task => String(task.hongguoInfo?.series_id) === seriesId
    && task.savePath && pathInside(job.root, task.savePath))
    .map(task => [String(task.hongguoInfo.vid), task]));
  const known = new Set(state.knownEpisodes(job.id, seriesId));
  const conflicts = pathConflicts(downloadTasks);
  const counts = { ...serviceUpdateCounts(), locked };
  const pending = [];
  for (const episode of available) {
    if (!stillCurrent()) return;
    const vid = String(episode.vid), index = Number(episode.vid_index);
    const previous = tasks.get(vid);
    const task = taskMatchesEpisode(previous || {}, seriesId, episode) ? previous : null;
    if (task?.status === 'completed' && (job.quality === 'auto' || Number.parseInt(task.actualQuality, 10) >= Number.parseInt(job.quality, 10))
      && hasCompleteTaskFile(task, conflicts)) {
      counts.existing++;
    } else if (task && !batchTaskHeld(task) && (isTaskInFlight(task) || task.retryAt)) {
      const field = task.status === 'downloading' ? 'downloading' : 'queued';
      counts[field]++;
    } else {
      const primary = path.join(directory, selectionEpisodeFilename(index, vid));
      try {
        const paths = [{ file: primary, classified: true }, ...candidates(episode).filter(candidate => candidate.file !== primary)];
        if (await reusableLocalEpisode(paths, seriesId, episode, job.quality, primary)) {
          counts.existing++;
          continue;
        }
      } catch (error) {
        if (error.code === 'LOCAL_MEDIA_TOOL_ERROR') throw error;
        counts.failed++;
        continue;
      }
      const field = task?.status === 'failed' && !task.retryAt && !task.resumeAfterRestart ? 'failed'
        : task || known.has(index) ? 'missing' : 'new';
      counts[field]++;
      pending.push([vid, index]);
    }
  }
  counts.pending = pending.length;
  return { counts, pending };
}

async function inspectOutputUpdate(state, job, item, stillCurrent) {
  const { source, seriesId } = item;
  if (source !== 'hongguo' && getCurrentSettings().builtin_sources?.[source] === false)
    throw new Error('此来源已关闭');
  const detail = await hongguo.fetchEpisodeList(seriesId, { force: true });
  const { available, locked } = selectionBatch.readEpisodeDirectory(detail, seriesId);
  if (!stillCurrent()) return;
  const counts = { ...serviceUpdateCounts(), locked };
  const previous = state.outputPlan(job.id, seriesId)?.detail?.episodes;
  const known = new Map((previous || []).map(episode => [String(episode.vid), episode]));
  const options = job.preview.options;
  const types = job.origin.typesBySeries?.[seriesId];
  const mediaRequested = options.outputs.includes('media') && (!types || types.includes('media'));
  const partsForSeries = options.outputs.includes('metadata')
    ? (options.metadataParts || (source === 'hongguo' ? METADATA_PARTS : ['base']))
      .filter(part => !types || types.includes(artifactKind(part))) : [];
  const media = [], metadata = [], pending = [], newEpisodes = [], unlockedEpisodes = [];
  const lookup = (episodeId, kind, index) => state.checkedArtifact(job.root, source, seriesId, episodeId, kind, index);
  const current = new Map(detail.episodes.map(episode => [String(episode.vid), episode]));
  const seriesChanged = previous && (known.size !== current.size || [...current].some(([id, item]) => {
    const prior = known.get(id);
    return !prior || Number(prior.vid_index) !== Number(item.vid_index) || Boolean(prior.locked) !== Boolean(item.locked);
  }));
  const refreshSeries = options.refreshSeriesMetadata || !!seriesChanged;
  const seriesMetadata = options.outputs.includes('metadata') && (!types || types.includes('metadata'))
    && (!options.metadataParts || options.refreshSeriesMetadata)
    && (refreshSeries || !lookup('', 'metadata'));
  for (const episode of available) {
    const episodeId = String(episode.vid);
    const index = Number(episode.vid_index);
    const prior = known.get(episodeId);
    const change = prior?.locked ? 'unlocked' : !prior && previous ? 'new' : 'missing';
    if (change === 'new') newEpisodes.push({ episodeId, index });
    if (change === 'unlocked') unlockedEpisodes.push({ episodeId, index });
    const ready = lookup(episodeId, 'media', index);
    const refresh = options.refreshEpisodeMetadata;
    if (mediaRequested && !ready) {
      counts[change === 'new' ? 'new' : 'missing']++;
      media.push({ episodeId, index, change });
    } else if (ready) counts.existing++;
    if (partsForSeries.length) {
      const parts = partsForSeries
        .filter(part => refresh || !state.checkedArtifact(job.root, source, seriesId, episodeId, artifactKind(part), index));
      if (parts.length) metadata.push({ episodeId, index, change: refresh ? 'refresh' : change, refresh, parts });
    }
    if (media.at(-1)?.episodeId === episodeId || metadata.at(-1)?.episodeId === episodeId) pending.push([episodeId, index]);
  }
  counts.pending = pending.length + Number(seriesMetadata);
  state.saveOutputPreview(job.preview.id, { seriesId, source, media, metadata, seriesMetadata,
    newEpisodes, unlockedEpisodes, refreshSeries });
  return { counts, pending };
}

function serviceDownloadBackend(state) {
  const lookup = id => {
    const job = state.getBatch(id);
    return job?.origin?.kind === 'service' ? job : null;
  };
  const tasksFor = (job, { byId, own } = indexDurableBatchTasks()) => durableBatchTasks(state, job, byId, own);
  const taskHistory = (job, tasks) => {
    const completed = state.completedTaskIds(job.id);
    const delivered = state.completedTaskMetadata(job.id);
    return tasks.map(task => {
      const { series_id, vid } = task.hongguoInfo || {};
      const current = series_id && vid && state.getMetadataWork(job.id, String(series_id), String(vid));
      const metadata = (current && legacyMetadataProgress(current)) || delivered.get(task.id);
      if (task.status !== 'completed' && hasHistoricalCompletion(state, job.id, completed, task)) {
        return { id: task.id, hongguoInfo: task.hongguoInfo, status: 'completed', historicalCompletion: true, metadata };
      }
      return metadata && task.status === 'completed' ? { ...task, metadata } : task;
    });
  };
  const held = task => !task.historicalCompletion && batchTaskHeld(task) && (task.resumeAfterRestart || task.retryAt || isTaskInFlight(task));
  const summarizeJob = (job, series) => {
    const programs = state.seriesTasks(job.id);
    const counts = { queued: 0, downloading: 0, completed: 0, retrying: 0, failed: 0, held: 0 };
    const metadataCounts = { pending: 0, completed: 0, failed: 0, unknown: 0, skipped: 0 };
    let episodeTotal = 0;
    for (const { media } of programs.values()) {
      if (!media) continue;
      const statuses = media.episodeStatuses;
      counts.queued += statuses.pending || 0;
      counts.downloading += (statuses.running || 0) + (statuses.downloading || 0);
      counts.completed += statuses.completed || 0;
      counts.retrying += media.retrying;
      counts.failed += (statuses.failed || 0) + (statuses.stopped || 0);
      counts.held += media.held;
      episodeTotal += Object.values(statuses).reduce((sum, count) => sum + count, 0);
      for (const field of Object.keys(metadataCounts)) metadataCounts[field] += media.delivery?.[field] || 0;
    }
    const items = state.countItems(job.id);
    const seriesTotal = items.pending + items.submitted + items.failed;
    const origin = job.origin;
    const category = origin.type === 'category' ? origin.request : null;
    const scope = category ? { type: 'category', source: category.source, category: category.category,
      genre: category.genre, categoryName: category.source === 'hongguo'
        ? serviceHongguoCategory(category.category, category.genre)?.label || category.category : category.category,
    } : { type: 'series', seriesId: origin.seriesId, source: origin.source || 'hongguo',
      title: series?.series_title || null, total: series?.total || series?.episode_count || null };
    const active = job.phase !== 'settled' || counts.queued + counts.downloading + counts.retrying > 0;
    const hasErrors = counts.failed || items.failed || job.preview?.skipped || job.scan?.stopReason === 'catalog_error';
    const status = job.cancelledAt ? 'cancelled' : job.paused ? 'paused' : active ? 'running'
      : hasErrors ? 'completed_with_errors' : 'completed';
    let deliveryStatus = status;
    if (status === 'completed') {
      if (metadataCounts.pending) deliveryStatus = 'downloaded';
      else if (metadataCounts.failed) deliveryStatus = 'completed_with_errors';
    } else if (status === 'completed_with_errors' && metadataCounts.pending) deliveryStatus = 'running';
    return { id: job.id, ...scope, items, seriesTotal, quality: job.quality, createdAt: job.createdAt, phase: job.phase,
      status, counts, deliveryStatus, metadataCounts, episodeTotal, tasks: state.batchTasks(job.id, programs) };
  };
  const publicTasks = (tasks = {}) => Object.fromEntries(Object.entries(tasks).map(([type,
    { episodeStatuses, delivery, deliveryError, deliveryRetryAt, seriesMetadataStatus, held, retrying, error, ...task }]) =>
    [type, { ...task, ...(error && { error: safeErrorText(error) }) }]));
  function summarizeOutputs(job, { summaryOnly = false } = {}) {
    const programs = state.seriesTasks(job.id);
    const stateOf = statuses => statuses.includes('running') ? 'running'
      : statuses.includes('completed_with_errors') ? 'completed_with_errors' : 'completed';
    const isActive = task => ['pending', 'retry', 'running'].includes(task?.status);
    const hasErrors = task => ['partial', 'failed'].includes(task?.status);
    const diagnostics = (error, retryAt) => ({ ...(error && { error: safeErrorText(error) }), ...(retryAt && { retryAt }) });
    const series = state.listBatchItems(job.id, -1, 0).map(({ item, status: admission, error }) => {
      const { seriesId, source } = item;
      const plan = state.outputPlan(job.id, seriesId);
      const tasks = programs.get(seriesId) || {};
      const row = { source, seriesId, tasks: publicTasks(tasks) };
      const admissionError = admission === 'failed' ? error || '剧目目录无法确认' : null;
      const types = job.origin.typesBySeries ? outputTaskTypes(job.origin, seriesId) : job.origin.outputs;
      if (types.includes('media')) {
        const media = tasks.media;
        const failed = media?.failed || 0;
        const status = admissionError ? 'completed_with_errors' : admission === 'pending' || isActive(media) ? 'running'
          : hasErrors(media) ? 'completed_with_errors' : 'completed';
        row.media = { status, targetEpisodes: plan?.mediaTotal ?? null, completedEpisodes: media?.completed || 0,
          ...(failed && { failedEpisodes: failed }), ...diagnostics(admissionError || media?.error, media?.retryAt) };
      }
      if (types.some(type => type !== 'media')) {
        const { metadata, comments, danmaku } = tasks;
        const parts = { base: metadata?.episodeStatuses || {}, comments: comments?.episodeStatuses || {}, danmaku: danmaku?.episodeStatuses || {} };
        const delivery = metadata || comments || danmaku;
        const stages = [metadata, comments, danmaku];
        const failed = stages.find(hasErrors);
        const waiting = stages.find(task => task?.retryAt);
        const status = stages.some(isActive) || (!plan && !admissionError) ? 'running'
          : failed || plan?.metadataChanged || (!plan && admissionError) ? 'completed_with_errors' : 'completed';
        row.metadata = { status, parts, ...(delivery?.seriesMetadataStatus && { seriesMetadataStatus: delivery.seriesMetadataStatus }),
          targetEpisodes: plan?.metadataTotal ?? null, completedEpisodes: delivery?.delivery?.completed || 0,
          ...diagnostics(delivery?.deliveryError || failed?.error || waiting?.error || (!plan && admissionError),
            delivery?.deliveryRetryAt || waiting?.retryAt) };
      }
      row.status = stateOf([row.media?.status, row.metadata?.status]);
      return row;
    });
    return { jobId: job.id, status: stateOf(series.map(item => item.status)),
      counts: { totalSeries: series.length, completedSeries: series.filter(item => item.status === 'completed').length,
        seriesWithErrors: series.filter(item => item.status === 'completed_with_errors').length },
      series, tasks: state.batchTasks(job.id, programs),
      ...(!summaryOnly && job.preview && { preview: { ...job.preview, series: state.outputPreviews(job.preview.id) } }),
    };
  }
  function finishArtifactDeletion(row) {
    deleteArtifactFile(serviceOptions.root, row);
    state.finishArtifactDeletion(row);
  }
  const jobId = key => key ? createHash('sha256').update('hongguo-service:' + key).digest('hex') : randomUUID();
  const upstreamError = error => ({ success: false, error: safeErrorText(error?.message || error),
    ...(error?.code === RATE_LIMITED && { code: error.code, group: error.group, retryAt: error.retryAt }) });
  const ensureQueue = () => {
    if (storageError || batchClosing || quitCleanup) throw new Error('下载队列暂时不可用');
  };
  const busy = job => !job || !!(job.cancelledAt || batchActions.has(job.id) || batchClosing || quitCleanup);
  const conflict = error => ({ success: false, error });
  return {
    hasJob: id => !!lookup(id),
    health() {
      const upstream = upstreamScheduler?.snapshot();
      const error = storageError?.error || batchRunnerError || upstream?.error || (batchClosing || quitCleanup ? '下载进程正在停止' : '');
      return { success: !error, worker: error ? 'degraded' : 'ready', upstream,
        ...(error && { error: safeErrorText(error) }) };
    },
    deleteArtifact({ source, seriesId, episodeId, kind }) {
      if (kind !== 'media' && state.hasPendingMetadataArtifact(seriesId, episodeId)) return conflict('成品有正在执行的采集任务');
      if (kind === 'media' && downloadTasks.some(task => task.hongguoInfo?.series_id === seriesId
          && String(task.hongguoInfo?.vid) === episodeId && isTaskInFlight(task))) return conflict('视频有正在执行的下载任务');
      const row = state.markArtifactDeleting(source, seriesId, episodeId, kind);
      if (!row) return { success: false, notFound: true, error: '成品不存在或已下架' };
      try { finishArtifactDeletion(row); } catch (error) { return conflict(safeErrorText(error.message)); }
      return { success: true };
    },
    modernJob: id => lookup(id)?.origin.type === 'outputs',
    submit({ source, seriesId, seriesIds, outputs, typesBySeries, quality, key }) {
      ensureQueue();
      const id = jobId(key);
      const existing = lookup(id);
      if (seriesIds) {
        const origin = { kind: 'service', type: 'outputs', source, seriesIds, outputs, flatOutput: true,
          ...(typesBySeries && { typesBySeries }) };
        if (existing) {
          const same = existing.origin.type === 'outputs' && existing.origin.source === source && existing.quality === quality
            && JSON.stringify(existing.origin.seriesIds) === JSON.stringify(seriesIds)
            && seriesIds.every(series => JSON.stringify(outputTaskTypes(existing.origin, series))
              === JSON.stringify(outputTaskTypes(origin, series)));
          return same ? { jobId: id, reused: true } : { conflict: true };
        }
        const rows = seriesIds.map(value => ({ source, seriesId: value, title: value }));
        persistSelectionBatch({ plans: [], summary: { root: serviceOptions.root, quality, rows } }, null, origin, id);
        return { jobId: id, reused: false };
      }
      if (existing) return existing.origin.seriesId === seriesId && existing.quality === quality
        ? { id, source, seriesId, reused: true } : { conflict: true };
      const row = { seriesId, source, title: seriesId, category: '未分类', genre: '', contentType: '' };
      persistSelectionBatch({ plans: [], summary: { root: serviceOptions.root, quality, rows: [row] } },
        null, { kind: 'service', source, seriesId, flatOutput: true, metadataIndependent: true }, id);
      return { id, source, seriesId, reused: false };
    },
    async search(keyword, { source, limit }, signal) {
      const channel = source === 'hongguo' && getCurrentSettings().search_app_enabled === true ? 'app' : 'web';
      const scope = { source, limit };
      try {
        const result = await managedRequestOperation({ operation: 'search', signal }, async () => {
          const deadline = requestTime() + 20000;
          const searchChannel = selected => seriesSearch.searchTopSeries(
            (page, cursor) => searchAtSource(keyword, { source, page, channel: selected, cursor, deadline }),
            { limit, deadline, signal },
          );
          try { return await searchChannel(channel); }
          catch (error) {
            throwIfAborted(signal);
            if (source !== 'hongguo' || [RATE_LIMITED, 'ERR_CANCELED', 'SECURITY_BLOCKED'].includes(error?.code)
              || requestTime() >= deadline) throw error;
            return searchChannel(channel === 'web' ? 'app' : 'web');
          }
        });
        return { ...scope, success: true, partial: result.partial, total: result.total,
          results: result.results.map(row => ({
            source, seriesId: String(row.series_id), title: row.series_title, total: row.episode_count || null,
          })), ...(result.error && { error: safeErrorText(result.error) }) };
      } catch (error) { return { ...scope, results: [], ...upstreamError(error) }; }
    },
    async getSeries({ source, seriesId }, signal) {
      try {
        if (source !== 'hongguo' && getCurrentSettings().builtin_sources?.[source] === false) throw new Error('此来源已关闭');
        const detail = await managedRequestOperation({ operation: 'episodes', signal }, () => hongguo.fetchEpisodeList(seriesId));
        const { total, available, locked } = selectionBatch.readEpisodeDirectory(detail, seriesId);
        return { success: true, source, seriesId, title: detail.series_title, total, listed: detail.episodes.length,
          downloadable: available.length, locked, episodes: detail.episodes.map(episode => ({
            index: Number(episode.vid_index), title: episode.title || '', locked: !!episode.locked,
          })).sort((a, b) => a.index - b.index) };
      } catch (error) { return { source, seriesId, ...upstreamError(error) }; }
    },
    async getSeriesMetadata(request, signal) {
      try {
        if (request.source !== 'hongguo' && getCurrentSettings().builtin_sources?.[request.source] === false)
          throw new Error('此来源已关闭');
        return { success: true, document: await managedRequestOperation({ operation: 'metadata', signal },
          () => require('./src/native/service-metadata').readSeriesMetadata(request)) };
      } catch (error) { return upstreamError(error); }
    },
    async getEpisodeMetadata(request, signal) {
      try {
        if (request.source !== 'hongguo' && getCurrentSettings().builtin_sources?.[request.source] === false)
          throw new Error('此来源已关闭');
        const episode = await managedRequestOperation({ operation: 'metadata', signal },
          () => require('./src/native/service-metadata').readEpisodeMetadata({ ...request, signal }));
        return { success: true, ...episode };
      } catch (error) { return { ...upstreamError(error), ...(error.code === 'EPISODE_NOT_FOUND' && { notFound: true }) }; }
    },
    async getRankings(ranking, signal) {
      const source = 'hongguo';
      const rankings = BROWSE_CATEGORIES.filter(item => item.group === 'rank').map(({ slug, label }) => ({ slug, label }));
      if (ranking === null) return { success: true, source, rankings };
      if (!rankings.some(item => item.slug === ranking)) return { success: false, invalid: true, error: '红果榜单无效' };
      try {
        const result = await managedRequestOperation({ operation: 'catalog', signal }, () =>
          seriesSearch.searchTopSeries(async page => {
            const { entries, hasMore } = await readServiceCategoryPage({ source, category: ranking, genre: '' }, page);
            return { success: true, hasMore, results: entries.map(entry => ({
              series_id: entry.seriesId, series_title: entry.title, total: entry.episodeTotal, rank: entry.rank,
            })) };
          }, { limit: 100, deadline: requestTime() + 20000, signal }));
        return { success: true, source, ranking, partial: result.partial,
          results: result.results.map(row => ({ seriesId: row.series_id, title: row.series_title, total: row.total, rank: row.rank })),
          ...(result.error && { error: safeErrorText(result.error) }) };
      } catch (error) { return upstreamError(error); }
    },
    async listCategories(source, signal) {
      if (source === 'hongguo') return { success: true, source, categories: BROWSE_CATEGORIES.filter(item => item.slug !== 'comic') };
      try {
        if (getCurrentSettings().builtin_sources?.[source] === false) throw new Error('此来源已关闭');
        const categories = await managedRequestOperation({ operation: 'catalog', signal }, async () => {
          if (source === 'xifan') {
            const values = await require('./src/native/xifan').listGenres();
            return values.map(({ slug, label }) => ({ slug, label }));
          }
          const result = await browseListForOptions({ source, page: 1 });
          if (!result.success) throw new Error(result.error);
          return [{ slug: '0', label: '全部' }, ...result.genres];
        });
        return { success: true, source, categories };
      } catch (error) { return { source, ...upstreamError(error) }; }
    },
    async getCategoryPage(request, page, signal) {
      if (request.source === 'hongguo' && !serviceHongguoCategory(request.category, request.genre))
        return { success: false, invalid: true, error: '红果分类或题材无效' };
      try {
        const { entries, hasMore, total, totalPages, genres } = await managedRequestOperation({ operation: 'catalog', signal },
          () => readServiceCategoryPage(request, page));
        return { success: true, ...request, page, hasMore, nextPage: hasMore ? page + 1 : null, total, totalPages,
          genres: request.source === 'hongguo' ? genres : [],
          results: entries.map(({ seriesId, title, episodeTotal, rank }) => ({ source: request.source, seriesId, title,
            total: episodeTotal, ...(rank && { rank }) })) };
      } catch (error) { return { ...upstreamError(error), ...(error.code === 'INVALID_CATALOG' && { invalid: true }) }; }
    },
    submitCategory({ key, quality, ...request }) {
      ensureQueue();
      if (request.source === 'hongguo' && !serviceHongguoCategory(request.category, request.genre))
        return { invalid: true, error: '红果分类或题材无效' };
      const id = jobId(key);
      const existing = lookup(id);
      const result = { id, type: 'category', source: request.source, reused: !!existing };
      if (existing) return existing.origin.type === 'category' && existing.quality === quality
        && Object.keys(request).every(field => existing.origin.request[field] === request[field]) ? result : { conflict: true };
      const { maxPages, maxSeries, startPage } = request;
      state.createBatch({ id, label: request.category, root: serviceOptions.root, quality,
        origin: { kind: 'service', type: 'category', request, flatOutput: true, metadataIndependent: true }, createdAt: Date.now(), run: randomUUID(),
        phase: 'catalog', page: startPage, paused: false, admitted: 0, revision: 1, trackEpisodes: true,
        scan: { round: 1, maxPages, maxSeries, roundPages: 0, roundSeries: 0, pagesScanned: 0, selected: 0,
          nextPage: startPage, remainder: null, duplicatePages: 0, attempts: 0, stopReason: null, error: null },
      }, []);
      batchRunner?.wake();
      return result;
    },
    continueCategory(id, { maxPages, maxSeries, round }) {
      ensureQueue();
      const job = lookup(id);
      const scan = job?.scan;
      if (scan?.round === round && scan.maxPages === maxPages && scan.maxSeries === maxSeries)
        return { success: true, id, round, reused: true };
      if (busy(job) || job.paused || job.phase === 'check' || job.preview?.status === 'applying'
        || !scan || !scan.stopReason || scan.nextPage === null || round !== scan.round + 1)
        return { success: false, error: '批次当前没有可继续扫描的目录位置，请刷新批次状态' };
      state.saveBatch({ ...job, phase: 'catalog', page: scan.nextPage, finishedAt: null, retryAt: null, error: null, appliedPreviewId: null,
        scan: { ...scan, round, maxPages, maxSeries, roundPages: 0, roundSeries: 0, attempts: 0, stopReason: null, error: null },
      });
      batchRunner?.wake();
      return { success: true, id, round, reused: false };
    },
    control(id, action) {
      const job = lookup(id);
      if (action === 'cancel' && job?.cancelledAt) return { success: true, id, status: 'cancelled', reused: true };
      if (busy(job)) return conflict('批次暂时不可操作');
      if (action === 'resume' && !job.paused && !pausedDownloadBatches.has(id) && !storageError && !batchRunnerError)
        return { success: true, id, status: 'resumed', reused: true };
      const paused = action === 'pause';
      const cancelled = action === 'cancel';
      const controls = { paused, controlRevision: (job.controlRevision || 0) + 1,
        error: paused ? job.error : null, ...(cancelled && { cancelledAt: Date.now(), retryAt: null }) };
      if (cancelled && job.preview && job.preview.status !== 'applied') controls.preview = { ...job.preview, status: 'cancelled' };
      if (action === 'resume' && storageError) saveDownloadTasks([]);
      state.saveBatch({ ...job, ...controls });
      if (paused) pausedDownloadBatches.add(id);
      else pausedDownloadBatches.delete(id);
      const count = refreshServiceTaskHolds(state, tasksFor(job), { stop: paused || cancelled });
      if (action === 'resume') batchRunnerError = '';
      pumpQueue();
      outputMetadataWorker?.wake();
      return { success: true, id, count, status: cancelled ? 'cancelled' : paused ? 'paused' : 'resumed' };
    },
    checkUpdate(id, options) {
      const job = lookup(id);
      if (busy(job) || job.paused) return conflict('请先恢复批次');
      if (job.phase === 'check') return { success: true, id, previewId: job.preview.id, status: 'checking', reused: true };
      if (job.phase !== 'settled') return conflict('请先完成当前批次的入队');
      const items = state.countItems(id);
      const preview = { id: randomUUID(), status: 'checking', checked: 0, seriesFailed: 0,
        seriesTotal: items.submitted + items.pending + items.failed,
        counts: serviceUpdateCounts(), startedAt: Date.now(),
        ...(job.origin.type === 'outputs' && { options: { outputs: options?.outputs || job.origin.outputs,
          refreshSeriesMetadata: options?.refreshSeriesMetadata === true,
          metadataParts: options?.metadataParts, refreshEpisodeMetadata: options?.refreshEpisodeMetadata === true } }) };
      state.beginCheck({ ...job, phase: 'check', preview, retryAt: null, error: null });
      batchRunner?.wake();
      return { success: true, id, previewId: preview.id, status: preview.status };
    },
    applyUpdate(id, previewId, outputs) {
      const job = lookup(id);
      if (busy(job) || job.paused || job.preview?.id !== previewId) return conflict('请先完成本次补全核对');
      const preview = job.preview;
      if (['applying', 'applied'].includes(preview.status)) return { success: true, id, previewId, status: preview.status, reused: true };
      if (job.phase !== 'settled' || preview.status !== 'ready') return conflict('请等待核对完成');
      if (job.origin.type === 'outputs') {
        const requested = outputs || preview.options.outputs;
        if (requested.some(value => !preview.options.outputs.includes(value))) return conflict('只可执行已核对的产物类型');
        const candidates = state.outputPreviews(preview.id).filter(row =>
          (requested.includes('media') && row.media.length)
          || (requested.includes('metadata') && (row.metadata.length || row.seriesMetadata)));
        const updateId = createHash('sha256').update(JSON.stringify(['update', previewId, requested])).digest('hex');
        if (lookup(updateId)) return { success: true, jobId: updateId, previewId, reused: true };
        if (!candidates.length) return { success: true, id, previewId, status: 'applied', selectedSeries: 0, reused: true };
        const seriesIds = candidates.map(row => row.seriesId);
        const selection = Object.fromEntries(candidates.map(row => [row.seriesId, {
          media: requested.includes('media') ? row.media : [],
          metadata: requested.includes('metadata') ? row.metadata : [],
          seriesMetadata: requested.includes('metadata') && row.seriesMetadata,
          refreshSeries: row.refreshSeries,
        }]));
        const rows = candidates.map(row => ({ source: row.source, seriesId: row.seriesId, title: row.seriesId }));
        persistSelectionBatch({ plans: [], summary: { root: job.root, quality: job.quality, rows } }, null,
          { ...job.origin, seriesIds, outputs: requested, selection, resumeBatch: job.id }, updateId);
        return { success: true, jobId: updateId, previewId, selectedSeries: candidates.length };
      }
      if (!preview.counts.pending) {
        state.saveBatch({ ...job, appliedPreviewId: preview.id, preview: { ...preview, status: 'applied', appliedAt: Date.now() } });
        return { success: true, id, previewId, status: 'applied', selectedSeries: 0 };
      }
      const run = randomUUID();
      const selectedSeries = state.applyCheck({ ...job, run, phase: 'submit', admitted: 0, error: null, retryAt: null, appliedPreviewId: preview.id,
        retrySeries: null, seriesAttempts: 0, finishedAt: null,
        preview: { ...preview, status: 'applying', skipped: 0, skippedEpisodes: [] },
        update: { run, newSeries: 0, newEpisodes: 0, untrackedSeries: 0 } });
      batchRunner?.wake();
      return { success: true, id, previewId, status: 'applying', selectedSeries };
    },
    listJobs(options) {
      const { batches, nextBefore } = state.listServiceBatches(options);
      if (!batches.length) return { jobs: [], nextBefore };
      const seriesById = new Map(seriesRegistry.map(series => [series.series_id, series]));
      const jobs = batches.map(job => {
        if (job.origin.type === 'outputs') {
          const { series: _series, ...summary } = summarizeOutputs(job, { summaryOnly: true });
          return { id: job.id, ...summary };
        }
        return summarizeJob(job, seriesById.get(job.origin.seriesId));
      });
      return { jobs, nextBefore };
    },
    getJobSeries(id, { offset, limit }) {
      const job = lookup(id);
      const rows = state.listBatchItems(id, limit + 1, offset);
      const programs = state.seriesTasks(id);
      const seriesById = new Map(seriesRegistry.map(series => [series.series_id, series]));
      const series = rows.slice(0, limit).map(({ item, status, error }) => {
        const { seriesId } = item;
        const title = item.title && item.title !== seriesId ? item.title : seriesById.get(seriesId)?.series_title || seriesId;
        return { seriesId, title, source: item.source || job.origin.source || job.origin.request?.source || 'hongguo', status,
          tasks: publicTasks(programs.get(seriesId)),
          ...(error && { error: safeErrorText(error) }) };
      });
      return { id, series, nextOffset: rows.length > limit ? offset + limit : null };
    },
    getJob(id, { offset = 0, limit } = {}) {
      const job = lookup(id);
      if (!job) return null;
      if (job.origin.type === 'outputs') return summarizeOutputs(job);
      const seriesId = job.origin.seriesId;
      const series = seriesRegistry.find(item => item.series_id === seriesId);
      const tasks = tasksFor(job);
      const summary = summarizeJob(job, series);
      const category = summary.type === 'category';
      if (!category) tasks.sort((a, b) => a.hongguoInfo?.vid_index - b.hongguoInfo?.vid_index);
      const failure = state.failedItems(id, 1, 0)[0];
      const error = job.scan?.error || failure?.error || job.error || batchRunnerError || storageError?.error;
      const episodeLimit = limit ?? (category ? 100 : tasks.length);
      const nextOffset = offset + episodeLimit < tasks.length ? offset + episodeLimit : null;
      const episodes = taskHistory(job, tasks.slice(offset, offset + episodeLimit)).map(task => ({
        ...(category && { seriesId: task.hongguoInfo?.series_id, title: task.hongguoInfo?.series_title }),
        index: task.hongguoInfo?.vid_index, status: held(task) ? (job.cancelledAt ? 'cancelled' : 'paused') : task.status,
        ...(task.status === 'completed' && !task.historicalCompletion && { fileId: task.id, actualQuality: task.actualQuality || null }),
        ...(task.status === 'completed' && (!task.historicalCompletion || task.metadata) && {
          metadataStatus: task.metadata?.status || 'unknown',
          deliveryStatus: ['pending', 'retry', 'failed'].includes(task.metadata?.status) ? 'downloaded' : 'completed',
          ...(['pending', 'retry', 'failed'].includes(task.metadata?.status) && { metadataStage: task.metadata?.stage || 'base' }),
          ...(task.metadata?.reason && { metadataSkipReason: task.metadata.reason }),
          ...(task.metadata?.retryAt && { metadataRetryAt: task.metadata.retryAt }),
          ...(task.metadata?.error && { metadataError: task.metadata.error }),
        }),
        ...(task.retryAt && { retryAt: task.retryAt }),
        ...(task.error && { error: safeErrorText(task.error) }),
      }));
      const details = category ? { scan: { round: job.scan.round, pagesScanned: job.scan.pagesScanned,
          selected: job.scan.selected, roundPages: job.scan.roundPages, roundSeries: job.scan.roundSeries,
          maxPages: job.scan.maxPages, maxSeries: job.scan.maxSeries, stopReason: job.scan.stopReason,
          nextPage: job.scan.nextPage, canContinue: !!job.scan.stopReason && job.scan.nextPage !== null && !job.cancelledAt
            && !job.paused && job.phase !== 'check' && job.preview?.status !== 'applying',
          pendingOnPage: job.scan.remainder?.entries.length || 0, retryAt: job.phase === 'catalog' ? job.retryAt || null : null },
      } : { locked: series?.episodes?.filter(episode => episode.locked).length ?? null };
      return { ...summary, ...details, preview: job.preview || null, cancelledAt: job.cancelledAt || null,
        admission: state.episodeCounts(job), episodes, nextOffset,
        ...(summary.source === 'hongguo' && { upstream: upstreamScheduler?.snapshot() }),
        ...(job.retryAt && { retryAt: job.retryAt }),
        ...(error && { error: safeErrorText(error) }) };
    },
    async retry(id) {
      const before = lookup(id);
      if (busy(before) || before.phase === 'check' || before.preview?.status === 'applying') return conflict('批次暂时不可操作');
      if (before.appliedPreviewId === undefined && before.lastUpdate?.run === before.run && before.preview?.status === 'ready')
        return conflict('请先重新确认已核对的补全分集');
      const result = await retryDownloadBatch(id);
      const job = lookup(id);
      if (result.success && !busy(job) && !job.paused) {
        const delivered = state.completedTaskMetadata(job.id);
        let metadataCount = 0;
        for (const task of tasksFor(job)) {
          if (task.status !== 'completed') continue;
          const previous = delivered.get(task.id);
          if (previous && previous.status !== 'failed') continue;
          const metadata = state.getMetadataWork?.(job.id, String(task.hongguoInfo?.series_id), String(task.hongguoInfo?.vid));
          const queued = (metadata?.status === 'failed' || task.metadata?.status === 'failed')
            && queueDownloadMetadata(task, undefined, true, job.id);
          const reopened = previous?.status === 'failed' && state.retryTaskMetadata(job.id, task.id);
          if (queued || reopened) metadataCount++;
        }
        if (metadataCount) result.metadataCount = metadataCount;
      }
      if (result.success && job?.scan?.stopReason === 'catalog_error' && !job.paused) {
        state.saveBatch({ ...job, phase: 'catalog', finishedAt: null, retryAt: null, error: null,
          scan: { ...job.scan, stopReason: null, attempts: 0, error: null } });
        batchRunner?.wake();
        return { ...result, catalog: true };
      }
      return result;
    },
    getFile(id, fileId) {
      const job = lookup(id);
      if (!job) return null;
      const task = tasksFor(job).find(item => item.id === fileId && item.status === 'completed');
      if (!hasCompleteTaskFile(task)) return null;
      try { return { ...task, fileIdentity: readVerifiedTaskIdentity(task) }; }
      catch (_) { return null; }
    },
  };
}

const batchActions = new Set();

async function retryDownloadBatch(id) {
  const state = store.getDownloadState?.();
  const job = state?.getBatch(String(id));
  if (!job || quitCleanup || batchClosing || batchActions.has(job.id)) return { success: false, error: '批次暂时不可操作' };
  batchActions.add(job.id);
  try {
    if (proxyStartupFallback) return { success: false, error: '请先修复网络代理配置' };
    if (job.paused) return { success: false, error: '请先完成或继续当前批次' };
    const { byId, own } = indexDurableBatchTasks();
    const candidates = durableBatchTasks(state, job, byId, own);
    const catalog = downloadSeriesCatalog(seriesRegistry, candidates);
    const legacyPreview = job.preview?.status === 'applied' && job.lastUpdate?.run === job.run ? job.preview.id : null;
    const previewId = job.appliedPreviewId === undefined ? legacyPreview : job.appliedPreviewId;
    const confirmed = new Map();
    const matchesPreview = task => {
      if (!previewId) return true;
      const { series_id, vid, vid_index } = task.hongguoInfo || {};
      const seriesId = String(series_id);
      if (!confirmed.has(seriesId)) {
        const scope = state.confirmedItem(job.id, seriesId);
        confirmed.set(seriesId, new Map(scope?.id === previewId ? scope.episodes : []));
      }
      return confirmed.get(seriesId).get(String(vid)) === Number(vid_index);
    };
    const completed = state.completedTaskIds(job.id);
    const eligible = task => task.status === 'failed' && !task.retryAt &&
      !hasHistoricalCompletion(state, job.id, completed, task) && matchesPreview(task);
    let changed = [];
    for (let index = 0; index < candidates.length; index++) {
      if (index > 0 && index % 100 === 0) await new Promise(resolve => setImmediate(resolve));
      const task = candidates[index];
      if (eligible(task) && !isCatalogEpisodeLocked(task, catalog)) changed.push(task);
    }
    if (batchClosing || quitCleanup) return { success: false, error: '批次暂时不可操作' };
    const current = state.getBatch(job.id);
    if (!current || current.run !== job.run || current.paused)
      return { success: false, error: '批次暂时不可操作' };
    const currentTasks = new Set(downloadTasks);
    changed = changed.filter(task => currentTasks.has(task) && eligible(task) && !isTaskInFlight(task));
    const snapshot = snapshotQueueTasks(changed);
    const inQueue = new Set(downloadQueue.map(task => task.id));
    const conflicts = changed.length > 0 ? pathConflicts(downloadTasks) : null;
    for (const task of changed) {
      clearSourceRetry(task);
      repairTaskDestination(task, conflicts);
      task.desktopBatchId = job.id;
      task.desktopBatchRun = current.run;
      task.desktopBatchAdmission ||= 'download';
      Object.assign(task, { status: 'pending', progress: 0, receivedBytes: 0, totalBytes: 0, cancelled: false });
      delete task.error;
      delete task.resumeAfterRestart;
      delete task.resumeRetryAt;
      if (!inQueue.has(task.id)) downloadQueue.push(task);
    }
    try { saveDownloadTasks(changed); }
    catch (error) { restoreQueueTasks(snapshot); throw error; }
    if (changed.length) refreshServiceTaskHolds(state, changed);
    let seriesCount = 0;
    if (state.countItems(job.id).failed) {
      seriesCount = state.beginUpdate({ ...current, phase: current.phase === 'settled' ? 'submit' : current.phase }, true, previewId);
    }
    batchRunnerError = '';
    pumpQueue();
    return { success: true, count: changed.length, seriesCount };
  } catch (error) {
    return { success: false, error: safeErrorText(error?.message || error) };
  } finally {
    batchActions.delete(job.id);

    batchRunner?.wake();
  }
}

function isTaskInFlight(task) {
  return task.status === 'pending' || task.status === 'downloading' || runningDownloads.has(task.id);
}

async function importExistingArtifacts(state, signal) {
  if (!state.needsArtifactImport()) return;
  const tasks = downloadTasks.filter(task => task.status === 'completed' && task.savePath);
  const conflicts = pathConflicts(downloadTasks);
  for (let offset = 0; offset < tasks.length && !signal.aborted; offset += 20) {
    const artifacts = [];
    for (const task of tasks.slice(offset, offset + 20)) {
      if (task.status !== 'completed' || !task.savePath || !pathInside(serviceOptions.root, task.savePath)
          || !hasCompleteTaskFile(task, conflicts)) continue;
      try {
        if (!readVerifiedTaskIdentity(task)) continue;
        const media = mediaArtifact(task);
        if (media) artifacts.push(media, ...completeMetadataArtifacts(task));
      } catch (error) { console.warn('[Artifacts] 现有成品暂未登记:', safeErrorText(error.message)); }
    }
    state.importArtifacts(artifacts, false);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  if (!signal.aborted) state.importArtifacts([], true);
}

// ===== 动态取源策略：签名包热更新，只允许声明式官方请求配置 =====
let appSourcePacks = null;

async function startWorker() {
  let startupStage = '读取本地数据';
  try {
    fs.mkdirSync(serviceOptions.root, { recursive: true, mode: 0o700 });
    store.init(path.join(serviceOptions.dataDir, 'data.json'), { separateDownloads: true });
    const state = store.getDownloadState();
    if (!state) throw new Error('下载服务无法打开批次数据库');
    for (const artifact of state.deletingArtifacts()) {
      try {
        deleteArtifactFile(serviceOptions.root, artifact);
        state.finishArtifactDeletion(artifact);
      } catch (error) { console.warn('[Artifacts] 删除尚未完成:', safeErrorText(error.message)); }
    }
    upstreamScheduler = createRequestScheduler({ state, ...requestSettings() });
    startDownloadBatchRunner(state);
    loadDownloadTasks();
    await recoverPublishedDownloads();
    refreshServiceTaskHolds(state, downloadTasks, { restore: false });
    loadSeriesRegistry();
    try { rebuildSeriesRegistryFromTasks(); } catch (_) { /* Storage errors are reported by health. */ }
    const settings = getCurrentSettings();
    playbackSourceOrder.setSourceOrder(settings.playback_source_order);
    startupStage = '初始化网络';
    downloadProxyPool = createDownloadProxyPool({ axios });
    installRequestScheduler(axios, upstreamScheduler);
    const proxyStartup = await applyProxyForStartup(settings);
    proxyStartupFallback = proxyStartup.fallback;
    if (proxyStartup.fallback) throw new Error(`启动代理不可用：${proxyStartup.reason}`);
    if (process.env.HG_LINUX_SDK_PLAYBACK && !isSdkPlaybackEnabled())
      console.warn('[Linux SDK] 已跳过：需要 Linux x86_64、绝对路径和直连网络');
    try {
      const bundledEnvelope = JSON.parse(fs.readFileSync(path.join(__dirname, 'source-packs', 'hongguo-playback.pack.json'), 'utf8'));
      appSourcePacks = createSourcePackService({ filePath: path.join(serviceOptions.dataDir, 'source-packs.json'),
        bundledEnvelope, request: (url, options) => axios.get(url, options) });
    } catch (error) {
      console.warn('[SourcePack] 内置动态取源包不可用:', error.message);
    }
    startupStage = '启动下载服务';
    downloadService = await startDownloadService(serviceOptions, serviceDownloadBackend(state));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.quit());
    if (serviceOptions.rankDownloadMode) {
      process.stdin.once('end', () => app.quit());
      process.stdin.resume();
    }
    console.log('[Download Service]', downloadService.address().port);
    setDanmakuIdentityFile(path.join(serviceOptions.dataDir, 'danmaku-client.json'));
    metadataController = new AbortController();
    void importExistingArtifacts(state, metadataController.signal).catch(error =>
      console.warn('[Artifacts] 现有成品登记未完成:', safeErrorText(error?.message || error)));
    outputMetadataWorker = createOutputMetadataWorker({ state, root: serviceOptions.root, signal: metadataController.signal,
      runUnproxied: withoutDownloadProxy,
      isEnabled: source => source === 'hongguo' || getCurrentSettings().builtin_sources?.[source] !== false,
      validateLegacy(input) {
        const task = downloadTasks.find(item => item.id === input.legacyTaskId);
        if (!task?.savePath || task.status !== 'completed' || path.dirname(task.savePath) !== input.directory
          || input.legacyIdentity !== undefined && input.legacyIdentity !== JSON.stringify(task.fileIdentity || task.downloadAttempt || null))
          return 'video_changed';
        const problem = completeTaskFileError(task, pathConflicts(downloadTasks));
        if (problem?.skipReason) return problem.skipReason;
        if (problem) throw Object.assign(new Error(problem.message), { retryable: false });
      },
      onProgress(row, input, summary) {
        const task = downloadTasks.find(item => item.id === input.legacyTaskId);
        if (task?.status !== 'completed' || !row.episode ||
          input.legacyIdentity !== undefined && input.legacyIdentity !== JSON.stringify(task.fileIdentity || task.downloadAttempt || null)) return;
        const metadata = legacyMetadataProgress({ ...row, status: summary.status, error: summary.error,
          parts: JSON.stringify(summary.parts), retry_at: summary.retryAt });
        saveMetadataProgress(task, metadata);
        if (metadata.status !== 'pending') logRankEpisode(task, '元数据 ' + metadata.status, metadata.error);
      },
    });
    const pendingMetadata = new Set(state.pendingMetadataTaskIds());
    if (pendingMetadata.size) {
      const conflicts = pathConflicts(downloadTasks);
      for (const task of downloadTasks) if (pendingMetadata.has(task.id)) queueDownloadMetadata(task, conflicts);
    }
    for (const task of downloadTasks) if (task.status === 'failed' && task.retryAt) armSourceRetry(task);
    if (enqueuePendingTasks()) pumpQueue();
    batchRunner.wake();
    outputMetadataWorker.wake();
    if (appSourcePacks) {
      const refreshSourcePacks = () => { void appSourcePacks.check().catch(() => {}); };
      refreshSourcePacks();
      setInterval(refreshSourcePacks, 6 * 60 * 60 * 1000).unref();
    }
  } catch (error) {
    console.error(`[Startup] ${startupStage}失败:`, safeErrorText(error?.message || String(error)));
    app.exit(1);
  }
}

app.on('before-quit', event => {
  if (quitCleanup) { event.preventDefault(); return; }
  downloadService?.close();
  downloadService?.closeAllConnections();
  metadataController?.abort();
  upstreamScheduler?.close();
  batchClosing = true;
  const pending = [batchRunner?.stop(), outputMetadataWorker?.stop(), ...downloadRuns.values()].filter(Boolean);
  const downloading = downloadQueue.length || pending.length || sourceRetryTimers.size;
  if (!downloading) return;
  event.preventDefault();
  try { pauseAllTasks(null, true); }
  catch (_) { app.exit(1); return; }
  let timer;
  quitCleanup = Promise.race([
    Promise.allSettled(pending).then(() => true),
    new Promise(resolve => { timer = setTimeout(() => resolve(false), 10000); }),
  ]).then(completed => {
    clearTimeout(timer);
    app.exit(completed ? 0 : 1);
  });
});

void startWorker();
