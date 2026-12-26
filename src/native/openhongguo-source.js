// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const os = require('node:os');
const { gunzipSync } = require('node:zlib');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const axios = require('axios');
const { abortError, throwIfAborted, withAbort, pauseRequestClock, boundedSignal, requestContext } = require('./request-signal');
const { normalizeDownloadQuality } = require('./download-quality');
const { canFallback } = require('./source-order');
const { isPublicMediaUrl } = require('./web-media-guard');

const ANONYMOUS_LIMIT_COOLDOWN_MS = 60_000;
const DETAIL_ROUTE = '/novel/player/video_detail/v1/';

function isSafeHttpsMediaUrl(value) {
  if (!isPublicMediaUrl(value)) return false;
  try { return new URL(String(value)).protocol === 'https:'; } catch { return false; }
}

function profilePath() {
  if (!process.versions.electron && process.env.HG_DOWNLOAD_SERVICE_DATA) {
    return path.join(process.env.HG_DOWNLOAD_SERVICE_DATA, 'openhongguo', 'anonymous.json');
  }
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'openhongguo', 'anonymous.json');
  } catch {
    const home = os.homedir() || '';
    const base = process.platform === 'win32'
      ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
      : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return path.join(base, 'openhongguo', 'anonymous.json');
  }
}

function createLazyClient({
  loadSdk = () => import('openhongguo'),
  createTransport = axiosTransport,
  getProfilePath = profilePath,
} = {}) {
  let pending = null;
  return async () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(loadSdk)
        .then(({ createClient, fileProfileStore }) => createClient({
          profile: fileProfileStore(getProfilePath()),
          transport: createTransport(),
          retryAttempts: 1,
          deviceResets: 0,
          timeoutMs: 15000,
        }))
        .catch(error => {
          pending = null;
          throw error;
        });
    }
    return pending;
  };
}

let sdkQueue = Promise.resolve();
let sdkCall;
const defaultClient = createLazyClient({ createTransport() {
  const transport = axiosTransport();
  // Go WASM callbacks may run from another caller's async resource.
  return request => sdkCall.run(transport, { ...request, signal: sdkCall.signal, relations: sdkCall.relations, metadata: sdkCall.metadata });
} });

function runSdkCall(operation, signal, relations, metadata) {
  const run = AsyncLocalStorage.snapshot();
  const resume = pauseRequestClock();
  const pending = sdkQueue.then(async () => {
    resume();
    throwIfAborted(signal);
    sdkCall = { run, signal, relations, metadata };
    try { return await operation(); }
    finally { sdkCall = undefined; }
  });
  sdkQueue = pending.catch(() => {});
  return withAbort(pending, signal);
}

function novelInfo(series) {
  const value = series.novel;
  const valid = id => typeof id === 'string' && /^[1-9]\d{0,29}$/.test(id);
  const id = valid(series.related_novel_book_id) ? series.related_novel_book_id : value?.book_id;
  if (!valid(id)) return null;
  if (value?.book_id !== id) return { book_id: id };
  const { title, short_title, status, tags, reads, show_at_episode, cover_url } = value;
  const novel = { book_id: id };
  if (typeof title === 'string' && title.trim()) novel.title = title.trim();
  if (typeof short_title === 'string' && short_title.trim()) novel.short_title = short_title.trim();
  if (Number.isInteger(status) && status >= 0) novel.status = status;
  if (Array.isArray(tags)) novel.tags = tags.filter(tag => typeof tag === 'string');
  if (Number.isSafeInteger(reads) && reads >= 0) novel.reads = reads;
  if (Number.isSafeInteger(show_at_episode) && show_at_episode > 0) novel.show_at_episode = show_at_episode;
  if (typeof cover_url === 'string') novel.cover_url = cover_url;
  return novel;
}

function isGenericRecommendation(label) {
  return /猜你喜欢|更多好剧/.test(String(label || '').replace(/\s/g, ''));
}

// The SDK returns only the first matching cell. Read every work in the
// recommendation response, keeping the upstream order and original labels.
function recommendationItems(cells, seriesId) {
  const items = [];
  const seen = new Set([seriesId]);
  for (const cell of cells) {
    const cell_title = typeof cell?.cell_name === 'string' ? cell.cell_name.trim() : '';
    // Series seasons are already delivered separately.
    if (!cell || Number(cell.show_type) === 547 || isGenericRecommendation(cell_title)) continue;
    for (const rows of [cell.video_data, cell.cell_data]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const id = String(row?.series_id_str || row?.series_id || row?.vid || '');
        const title = row?.series_title || row?.title;
        if (!/^[1-9]\d{0,29}$/.test(id) || seen.has(id) || typeof title !== 'string' || !title.trim()) continue;
        seen.add(id);
        items.push({ id, title, show_type: cell.show_type, cell_title, description: row.series_intro,
          cover_url: row.series_cover || row.cover, episode_count: row.episode_cnt });
      }
    }
  }
  if (!items.length) return null;
  return { show_type: items[0].show_type, cell_title: items[0].cell_title, items };
}

// seasons() hides the detail it fetched, and seriesRecommend() drops show_type.
// Read these fields from the same responses without changing the SDK's input.
function inspectRelation(trace, route, body) {
  const detail = route === DETAIL_ROUTE;
  if (!detail && !(trace.recommending && route === '/reading/bookapi/plan/v1/')) return;
  try {
    const bytes = body[0] === 31 && body[1] === 139 ? gunzipSync(body, { maxOutputLength: 8 * 1024 * 1024 }) : body;
    const { code, data } = JSON.parse(bytes.toString(), (_, value, context) =>
      typeof value === 'number' && !Number.isSafeInteger(value) ? context.source : value);
    if (Number(code ?? 0) !== 0) return;
    if (!detail) {
      trace.recommendations = recommendationItems(data, trace.seriesId);
      return;
    }
    const video = data.video_data;
    const id = String(video.series_id_str || video.series_id);
    if (id !== trace.seriesId || (video.series_id && String(video.series_id) !== trace.seriesId)) {
      trace.mismatch = true;
      return;
    }
    if (trace.directory) {
      trace.series = {
        id, title: video.series_title, description: video.series_intro, cover_url: video.series_cover,
        episode_count: video.episode_cnt, content_type: video.content_type, related_album_id: video.related_album_id,
        digg_count: video.digg_cnt, play_count: video.series_play_cnt,
      };
    }
    const book = data.video_relate_book?.book_info;
    trace.novel = novelInfo({
      related_novel_book_id: String(video.related_novel_book_id ?? ''),
      novel: book && {
        book_id: String(book.book_id), title: book.book_name, short_title: book.book_short_name,
        status: Number(book.creation_status ?? -1), reads: book.read_count == null ? undefined : Number(book.read_count),
        tags: book.tags?.split(',').map(tag => tag.trim()).filter(Boolean),
        cover_url: book.thumb_url, show_at_episode: data.video_relate_book.ShowInEpisodeIndex?.[0],
      },
    });
  } catch { /* Optional fields must not break the SDK's own response handling. */ }
}

function axiosTransport({ request = axios, timeout = 15000 } = {}) {
  return async req => {
    const route = new URL(req.url).pathname;
    let metadata = req.metadata && route === '/novel/player/multi_video_detail/player/v1';
    if (req.relations) {
      // seasons() can silently fall back to matching titles. Only accept explicit upstream links.
      if (route.startsWith('/reading/bookapi/search/')) {
        req.relations.searchBlocked = true;
        throw new Error('不按标题推测系列关系');
      }
      if (route === '/novel/player/album_detail/v1/') req.relations.albumRequested = true;
      if (route === DETAIL_ROUTE && req.relations.reuse) {
        const detail = req.relations.reuse;
        req.relations.reuse = null;
        return detail;
      }
      metadata = req.relations.directory ? req.metadata && route === DETAIL_ROUTE
        : ['/reading/bookapi/plan/v1/', DETAIL_ROUTE, '/novel/player/album_detail/v1/'].includes(route);
    }
    const requestHeaders = { ...(req.headers || {}) };
    for (const name of Object.keys(requestHeaders)) {
      if (name.toLowerCase() === 'accept-encoding') delete requestHeaders[name];
    }
    requestHeaders['Accept-Encoding'] = 'gzip';
    const response = await request({
      method: req.method || 'GET',
      hgRoute: 'openhongguo',
      ...(metadata && { hgQueue: 'metadata' }),
      ...(route.startsWith('/novel/commentapi/comment/list/') && { hgQueue: 'discussion' }),
      url: req.url,
      headers: requestHeaders,
      ...(req.body?.length ? { data: Buffer.from(req.body) } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      responseType: 'arraybuffer',
      responseEncoding: null,
      transformResponse: [data => data],
      decompress: false,
      maxContentLength: 8 * 1024 * 1024,
      maxRedirects: 5,
      beforeRedirect: (options, response, request) => {
        const target = response?.headers?.location
          ? new URL(response.headers.location, request?.url || req.url).href
          : `${options.protocol || ''}//${options.hostname || ''}${options.port ? `:${options.port}` : ''}${options.path || '/'}`;
        if (!isPublicMediaUrl(target)) throw Object.assign(new Error('openhongguo 重定向地址不安全'), { code: 'SECURITY_BLOCKED' });
      },
      timeout,
      validateStatus: () => true,
    });
    const headers = {};
    const cookies = {};
    for (const [name, raw] of Object.entries(response.headers || {})) {
      if (name === 'set-cookie') {
        for (const line of Array.isArray(raw) ? raw : [raw]) {
          const pair = String(line || '').split(';', 1)[0];
          const index = pair.indexOf('=');
          if (index > 0) cookies[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
        }
      } else if (name !== 'cookie' && raw !== undefined) {
        headers[name] = Array.isArray(raw) ? String(raw[0]) : String(raw);
      }
    }
    const body = Buffer.from(response.data || []);
    if (req.relations && response.status === 200) {
      inspectRelation(req.relations, route, body);
      if (req.relations.directory && route === DETAIL_ROUTE && req.relations.series && metadata) {
        req.relations.reuseBody = { status: 200, body, cookies: {},
          headers: headers['content-encoding'] ? { 'content-encoding': headers['content-encoding'] } : {} };
      }
    }
    return {
      status: Number(response.status) || 0,
      headers,
      cookies,
      body: new Uint8Array(body),
    };
  };
}

function streamPixels(stream) {
  const pair = [stream?.width, stream?.height].map(Number);
  return pair.every(value => Number.isFinite(value) && value > 0) ? Math.min(...pair) : 0;
}

function selectStreams(playback, quality, allowLowerQuality) {
  const requested = normalizeDownloadQuality(quality);
  const target = requested === 'auto' ? 0 : Number(String(requested).replace(/\D/g, '')) || 0;
  const rows = (Array.isArray(playback?.streams) ? playback.streams : [])
    .filter(stream => stream && (stream.url || stream.backup_url) && !stream.dash)
    .map(stream => {
      const codec = String(stream.codec || '').toLowerCase();
      return {
        stream,
        pixels: streamPixels(stream),
        codec,
        safeUrls: [stream.url, stream.backup_url].filter(url => isSafeHttpsMediaUrl(url)),
        codecRank: ['h264', 'avc', 'avc1'].includes(codec) ? 0
          : ['bytevc1', 'hvc1', 'hev1', 'hevc', 'h265'].includes(codec) ? 1 : 9,
      };
    })
    .filter(row => row.codecRank < 9 && row.safeUrls.length > 0)
    .filter(row => requested === 'auto' || allowLowerQuality || !target || row.pixels >= target)
    .sort((a, b) => {
      if (requested === 'auto') {
        return a.codecRank - b.codecRank || b.pixels - a.pixels || (a.stream.hls ? 1 : 0) - (b.stream.hls ? 1 : 0);
      }
      const aMeets = !target || a.pixels >= target;
      const bMeets = !target || b.pixels >= target;
      if (aMeets !== bMeets) return Number(bMeets) - Number(aMeets);
      return (aMeets ? a.pixels - b.pixels : b.pixels - a.pixels)
        || a.codecRank - b.codecRank
        || (a.stream.hls ? 1 : 0) - (b.stream.hls ? 1 : 0);
    });
  if (!rows.length && requested !== 'auto' && !allowLowerQuality) {
    throw Object.assign(new Error(`本集暂无满足 ${requested} 的 openhongguo 片源，未降级`), {
      code: 'QUALITY_UNAVAILABLE', quality: requested,
    });
  }
  if (requested === 'auto' && !allowLowerQuality) {
    const best = rows[0]?.pixels || 0;
    return rows.filter(row => row.pixels === best);
  }
  return rows;
}

function candidateFrom(stream, playback, contentKey, vid) {
  const urls = [stream.url, stream.backup_url].filter(url => isSafeHttpsMediaUrl(url));
  const codec = String(stream.codec || '').toLowerCase();
  return urls.map(url => ({
    url,
    source: 'openhongguo',
    sourceProvider: 'openhongguo',
    vid: String(playback.episode_id || vid),
    codec: ['bytevc1', 'hvc1', 'hev1', 'hevc', 'h265'].includes(codec) ? 'hevc' : codec || '',
    format: stream.hls ? 'hls' : 'mp4',
    quality: stream.definition || stream.quality || '',
    width: Number(stream.width) || undefined,
    height: Number(stream.height) || undefined,
    duration: Number(playback.duration_seconds) || 0,
    contentKey,
    userAgent: 'okhttp/4.12.0',
  }));
}

function episodeContentType(value, fallback = '1004') {
  const normalized = String(value ?? '');
  return ['1001', '1004'].includes(normalized) ? normalized : fallback;
}

function safeCoverUrl(value) {
  const url = String(value || '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}

function createOpenhongguoSource({
  getClient = defaultClient,
  now = Date.now,
  anonymousLimitCooldownMs = ANONYMOUS_LIMIT_COOLDOWN_MS,
} = {}) {
  const invoke = getClient === defaultClient ? runSdkCall
    : (operation, signal) => withAbort(operation(), signal);
  let anonymousLimitedUntil = 0;
  let resettingDevice = null;
  const noteFailure = error => {
    if (error?.code === 'ANONYMOUS_LIMITED') anonymousLimitedUntil = now() + anonymousLimitCooldownMs;
    return error;
  };
  const resetDeviceOnce = (client, signal) => {
    if (!resettingDevice) {
      resettingDevice = invoke(() => client.resetDevice(), signal).finally(() => {
        resettingDevice = null;
      });
    }
    return resettingDevice;
  };
  function checkAvailability(signal) {
    throwIfAborted(signal);
    if (now() < anonymousLimitedUntil) {
      throw Object.assign(new Error('openhongguo 匿名设备暂时受限，已跳过本次请求'), {
        code: 'ANONYMOUS_LIMITED',
        cooldown: true,
      });
    }
  }
  async function resolve(vid, options = {}) {
    checkAvailability(options.signal);
    const client = await withAbort(getClient(), options.signal);
    let result;
    try {
      result = await invoke(() => client.resolvePlayback(String(vid)), options.signal);
    } catch (error) {
      throwIfAborted(options.signal);
      noteFailure(error);
      if (error?.code === 'DEVICE_REJECTED' && typeof client.resetDevice === 'function') {
        await withAbort(resetDeviceOnce(client, options.signal), options.signal).catch(() => {});
        throwIfAborted(options.signal);
        try {
          result = await invoke(() => client.resolvePlayback(String(vid)), options.signal);
        } catch (retryError) {
          throw noteFailure(retryError);
        }
      } else throw error;
    }
    const playback = result?.playback;
    if (!playback || !Array.isArray(playback.streams) || !playback.streams.length) {
      throw Object.assign(new Error('openhongguo 未返回可播放片源'), { code: 'MISSING_MODEL' });
    }
    const contentKey = result.contentKey?.key || '';
    if (playback.protected && !/^[a-f0-9]{32}$/i.test(contentKey)) {
      throw Object.assign(new Error('openhongguo 未返回有效内容密钥'), { code: 'INVALID_RESPONSE' });
    }
    const rows = selectStreams(playback, options.quality, options.allowLowerQuality === true);
    const candidates = rows.flatMap(row => candidateFrom(row.stream, playback, contentKey || null, vid));
    if (!candidates.length) throw Object.assign(new Error('openhongguo 未返回有效视频地址'), { code: 'MISSING_MODEL' });
    return { ...candidates[0], candidates };
  }

  async function list(seriesId, options = {}) {
    checkAvailability(options.signal);
    const sid = String(seriesId);
    if (!/^\d{1,30}$/.test(sid)) throw Object.assign(new Error('红果剧集编号无效'), { code: 'INVALID_OPTIONS' });
    const client = await withAbort(getClient(), options.signal);
    const query = async () => {
      if (client.listEpisodes) {
        const trace = { seriesId: sid, directory: true };
        try {
          const page = await invoke(() => client.listEpisodes(sid), options.signal, trace, options.metadata);
          const rows = page?.items;
          if (trace.mismatch || (Array.isArray(rows) && rows.some(row => row?.series_id && String(row.series_id) !== sid)))
            throw Object.assign(new Error('openhongguo 分集归属不匹配'), { code: 'VIDEO_DETAIL_EPISODE_MISMATCH' });
          // The SDK currently returns a single page. Never publish a preview as the entire series.
          const count = Number(trace.series?.episode_count);
          if (page?.has_more === false && Array.isArray(rows) && rows.length && count === rows.length &&
              rows.every((row, i) => row?.number === i + 1 && row.series_id === sid &&
                typeof row.id === 'string' && /^[1-9]\d{0,29}$/.test(row.id)) &&
              new Set(rows.map(row => row.id)).size === count) {
            if (options.sdkDetail && trace.reuseBody)
              Object.assign(options.sdkDetail, { seriesId: sid, response: trace.reuseBody, novel: trace.novel });
            return [{ series: { ...trace.series, novel: trace.novel }, episodes: rows }];
          }
        } catch (error) {
          throwIfAborted(options.signal);
          if (trace.mismatch) throw Object.assign(new Error('openhongguo 节目编号不匹配'), { code: 'VIDEO_DETAIL_EPISODE_MISMATCH' });
          if (error?.code === 'ANONYMOUS_LIMITED' || !canFallback(error)) throw noteFailure(error);
        }
      }
      try { return await invoke(() => client.getSeriesBatch([sid]), options.signal, undefined, options.metadata); }
      catch (error) { throw noteFailure(error); }
    };
    let details;
    try {
      details = await query();
    } catch (error) {
      throwIfAborted(options.signal);
      if (error?.code === 'DEVICE_REJECTED' && typeof client.resetDevice === 'function') {
        await withAbort(resetDeviceOnce(client, options.signal), options.signal).catch(() => {});
        throwIfAborted(options.signal);
        details = await query();
      } else {
        throw error;
      }
    }
    const detail = Array.isArray(details) ? details[0] : null;
    const series = detail?.series;
    const rows = Array.isArray(detail?.episodes) ? detail.episodes : [];
    if (series?.id && String(series.id) !== sid)
      throw Object.assign(new Error('openhongguo 节目编号不匹配'), { code: 'VIDEO_DETAIL_EPISODE_MISMATCH' });
    if (!series?.id || !rows.length) {
      throw Object.assign(new Error('openhongguo 未返回完整分集'), { code: 'INVALID_RESPONSE' });
    }
    const requestedContentType = episodeContentType(options.content_type || options.contentType, '');
    const seriesContentType = episodeContentType(series?.content_type, '');
    const seriesCover = safeCoverUrl(series.cover_url);
    const episodes = rows.map((item, index) => {
      const vid = String(item?.id || '');
      if (item?.series_id && String(item.series_id) !== sid)
        throw Object.assign(new Error('openhongguo 分集归属不匹配'), { code: 'VIDEO_DETAIL_EPISODE_MISMATCH' });
      if (!/^\d{1,30}$/.test(vid) || !item?.series_id) {
        throw Object.assign(new Error('openhongguo 分集数据异常'), { code: 'INVALID_RESPONSE' });
      }
      const contentType = requestedContentType || episodeContentType(item?.content_type, seriesContentType || '1004');
      return {
        vid,
        vid_index: Number(item.number) > 0 ? Number(item.number) : index + 1,
        title: item.title || '',
        series_id: sid,
        series_title: series.title || '未命名短剧',
        cover: safeCoverUrl(item.cover_url) || seriesCover,
        content_type: contentType,
        web_available: null,
        locked: item.playable === false,
        like_count: Number.isSafeInteger(item.digg_count) && item.digg_count >= 0 ? item.digg_count : null,
        comment_count: Number.isSafeInteger(item.comment_count) && item.comment_count >= 0 ? item.comment_count : null,
      };
    }).sort((a, b) => a.vid_index - b.vid_index);
    if (episodes.some(item => !Number.isSafeInteger(item.vid_index))
        || new Set(episodes.map(item => item.vid_index)).size !== episodes.length
        || new Set(episodes.map(item => item.vid)).size !== episodes.length
        || Number(series.episode_count) > episodes.length) {
      throw Object.assign(new Error('openhongguo 分集列表不完整'), { code: 'INVALID_RESPONSE' });
    }
    const topContentType = requestedContentType || seriesContentType || episodes[0]?.content_type || '1004';
    return {
      series_id: sid,
      series_title: series.title || '未命名短剧',
      cover: seriesCover || (episodes[0] && episodes[0].cover) || '',
      novel: novelInfo(series),
      description: series.description || '',
      like_count: Number.isSafeInteger(series.digg_count) && series.digg_count >= 0 ? series.digg_count : null,
      play_count: Number.isSafeInteger(series.play_count) && series.play_count >= 0 ? series.play_count : null,
      content_type: topContentType,
      ...(/^[1-9]\d{0,29}$/.test(series.related_album_id) && { related_album_id: series.related_album_id }),
      total: episodes.length,
      web_accessible_episodes: null,
      episodes,
      source: 'openhongguo',
    };
  }

  const limitedUntil = new Map();
  async function query(operation, { scope, signal = requestContext()?.signal, timeout = 8000 } = {}) {
    throwIfAborted(signal);
    if (timeout <= 0) throw Object.assign(new Error('来源请求超时'), { code: 'ETIMEDOUT' });
    const budget = boundedSignal(signal, timeout);
    try {
      if (now() < limitedUntil.get(scope))
        throw Object.assign(new Error('该接口匿名访问暂时受限'), { code: 'ANONYMOUS_LIMITED', cooldown: true });
      const client = await withAbort(getClient(), budget.signal);
      return await invoke(() => operation(client), budget.signal);
    } catch (error) {
      throwIfAborted(signal);
      if (requestContext()?.deferred) throw requestContext().deferred;
      if (error?.code === 'ANONYMOUS_LIMITED' && !error.cooldown) limitedUntil.set(scope, now() + anonymousLimitCooldownMs);
      throw budget.signal.aborted ? abortError(budget.signal) : error;
    } finally {
      budget.dispose();
    }
  }

  async function relations(seriesId, { albumId, includeRecommendations = true, signal = requestContext()?.signal, sdkDetail } = {}) {
    const trace = { seriesId };
    if (sdkDetail?.seriesId === seriesId) {
      trace.reuse = sdkDetail.response;
      trace.novel = sdkDetail.novel;
    }
    async function optional(query) {
      const budget = boundedSignal(signal, 5000);
      try {
        checkAvailability(budget.signal);
        const client = await withAbort(getClient(), budget.signal);
        return await invoke(() => query(client), budget.signal, trace);
      } catch (error) {
        throwIfAborted(signal);
        noteFailure(error);
        return null;
      } finally {
        budget.dispose();
      }
    }
    const seasons = await optional(client => client.seasons(seriesId));
    // SDK may already have fetched the album as the authoritative season list.
    const id = [albumId, seasons?.id].find(value => typeof value === 'string' && /^[1-9]\d{0,29}$/.test(value));
    let album = null;
    if (trace.albumRequested && seasons?.id === id) {
      if (!trace.searchBlocked) album = seasons;
    } else if (id && (!trace.albumRequested || (seasons?.id && seasons.id !== id))) {
      album = await optional(client => client.getAlbum(id));
    }
    trace.recommending = true;
    const cell = includeRecommendations && await optional(client => client.seriesRecommend(seriesId));
    const recommendations = cell ? trace.recommendations ?? null : null;
    throwIfAborted(signal);
    return { novel: trace.novel, recommendations, seasons: trace.searchBlocked ? null : seasons, album, albumId: id };
  }

  return { resolve, list, relations, query };
}

const provider = createOpenhongguoSource();
module.exports = {
  profilePath,
  isGenericRecommendation,
  axiosTransport,
  createLazyClient,
  selectStreams,
  candidateFrom,
  createOpenhongguoSource,
  search: (keyword, cursor, { tab = '剧集', ...options } = {}) =>
    provider.query(client => client.search(keyword, { tab, cursor }), { ...options, scope: 'search' }),
  filterPanel: (genre, options) => provider.query(client => client.shortFilterPanel(genre), { ...options, scope: 'filter' }),
  filter: (selections, cursor, options) => provider.query(client => client.shortFilter({ selections, cursor }), { ...options, scope: 'filter' }),
  danmakuPage: (seriesId, vid, cursor, signal) => provider.query(client =>
    client.listDanmaku(seriesId, vid, { cursor }), { signal, scope: 'danmaku', timeout: 15000 }),
  fetchSeriesRelations: (...args) => provider.relations(...args),
  fetchEpisodeList: (...args) => provider.list(...args),
  fetchPlayUrlSingle: (...args) => provider.resolve(...args),
};
