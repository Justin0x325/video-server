const { isPlayerId, isWebEpisodeToken } = require('./hongguo-episode-id');
const axios = require('axios');
const { readRouterData, publicMetadata, decodeHtml } = require('./catalog');
const { networkFailure, requestTimeoutSignal } = require('./request-signal');
const SITE = 'https://hongguoduanju.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const cache = new Map();
const pending = new Map();
const count = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
const text = value => typeof value === 'string' ? value.trim() : '';

// Export review limit adapted from jayeeliu's PR #61 (GPL-3.0).
function reviews(value, max = 50) {
  return { total: count(value?.total_count), items: (Array.isArray(value?.reviews) ? value.reviews : [])
    .filter(item => typeof item?.content === 'string' && item.content.trim()).slice(0, max).map(item => {
      const created = count(item.create_time);
      return { author: typeof item.user_name === 'string' ? item.user_name.slice(0, 200) : '',
        avatar: typeof item.user_avatar === 'string' && /^https?:\/\//i.test(item.user_avatar) ? item.user_avatar.slice(0, 4096) : '',
        content: item.content.slice(0, 20000), created_at: created ? created * (created < 1e12 ? 1000 : 1) : null,
        likes: count(item.digg_count), rating: count(item.rating) };
    }) };
}

function parsePublicDetails(html, seriesId, vid = '', options = {}) {
  const router = readRouterData(html);
  const playerId = options.playerId || vid;
  const loaders = Object.values(router.loaderData || {});
  const data = loaders.find(value => value?.seriesDetail && value.isSuccess !== false)
    ?? loaders.find(value => value?.series_id != null || (playerId && value?.vid != null));
  const details = data?.seriesDetail;
  const detailId = String(details?.series_id ?? '');
  const hasSeriesId = /^\d{1,30}$/.test(detailId);
  if ((hasSeriesId && detailId !== seriesId) || (data?.series_id != null && String(data.series_id) !== seriesId)) {
    throw new Error('来源页面剧集不匹配');
  }
  if (playerId && (hasSeriesId || data?.vid != null) && String(data?.vid) !== playerId) throw new Error('来源页面分集不匹配');
  if (!hasSeriesId || data.isSuccess === false)
    throw Object.assign(new Error('来源页面未返回公开剧集信息'), { code: 'ROUTER_DATA_MISSING' });
  const social = data.seriesSocialInfo || {};
  const episodeReviews = data.episodeSocialInfo?.reviews;
  return { success: true, series_id: seriesId, episode_id: vid || null,
    ...publicMetadata(data.seriesDetail),
    tags: Array.isArray(details.tags) ? [...new Set(details.tags.map(text).filter(Boolean))] : [],
    description: typeof data.seriesDetail.series_intro === 'string' ? data.seriesDetail.series_intro : '',
    title: typeof details.series_name === 'string' ? details.series_name : '',
    total_episodes: count(details.episode_cnt ?? details.series_episode_info?.episode_cnt),
    web_accessible_episodes: count(details.accessible_episode_cnt),
    record_number: text(details.record_number) || null,
    series_group_id: text(details.season_info?.series_group_id) || null,
    cast: (Array.isArray(details.celebrities) ? details.celebrities : []).map(item => ({
      name: text(item?.nickname) || text(item?.name) || text(item?.celebrity_name),
      role: text(item?.role_name) || text(item?.character_name),
      subtitle: text(item?.sub_title), id: text(item?.celebrity_id) || null, avatar: text(item?.avatar),
    })).filter(item => item.name),
    cover: typeof data.seriesDetail.series_cover === 'string' ? data.seriesDetail.series_cover : '',
    rating: count(social.rating), rating_count: count(social.rating_count),
    like_count: count(social.series_like_count), favorite_count: count(social.series_favorite_count),
    rank_label: text(social.rank_label) || null,
    heat: { score: count(social.hot_score_data?.score), text: text(social.hot_score_data?.text) || null },
    reviews: reviews(social.reviews, options.reviewsLimit ?? 50),
    episode_reviews: vid && episodeReviews && typeof episodeReviews === 'object'
      ? reviews(episodeReviews, options.reviewsLimit ?? 50) : null,
    episode_like_count: vid ? count(data.episodeSocialInfo?.episode_like_count) : null,
    sourceUrl: vid ? `${SITE}/player/${seriesId}/${playerId}` : `${SITE}/detail?series_id=${seriesId}` };
}

function fetchPage(url, queue, { timeout = 10000, referer = `${SITE}/` } = {}) {
  // Axios defaults preserve the app's configured proxy; no cookies or account headers are added.
  return axios.get(url, { timeout, signal: requestTimeoutSignal(timeout),
    maxRedirects: 0, responseType: 'text', maxContentLength: 8 * 1024 * 1024,
    ...(queue && { hgQueue: queue }),
    headers: { 'User-Agent': UA, Referer: referer } });
}

function relatedWorksPayload(html) {
  // Modern.js resolves the deferred loader using an HTML-encoded JSON argument.
  for (const [, attributes] of String(html).matchAll(/<script\b([^>]*)>/gi)) {
    if (!/\sdata-fn-name=["']r["']/.test(attributes)) continue;
    const encoded = attributes.match(/\sdata-fn-args=(?:"([^"]*)"|'([^']*)')/);
    if (!encoded) continue;
    try {
      const [route, key, value] = JSON.parse(decodeHtml(encoded[1] ?? encoded[2]));
      if (route !== 'detail_page' || key !== 'recommendations') continue;
      const payload = typeof value === 'string' ? JSON.parse(value) : value;
      if (Array.isArray(payload?.relatedDramas)) return payload;
    } catch { /* Ignore malformed optional data. */ }
  }
  return readRouterData(html).loaderData?.detail_page?.recommendations;
}

async function readRelatedWorks(html, seriesId, queue, referer) {
  const initial = relatedWorksPayload(html);
  if (!Array.isArray(initial?.relatedDramas) || initial.isSuccess === false) return null;
  const seen = new Set([seriesId]);
  const items = [];
  let valid = true;
  const append = rows => {
    for (const row of rows) {
      const id = row?.series_id;
      const title = text(row?.series_name);
      if (seen.has(id)) continue;
      if (typeof id !== 'string' || !/^[1-9]\d{0,29}$/.test(id) || !title) { valid = false; continue; }
      seen.add(id);
      const episodeCount = Number(/^(?:共|全|更新至)\s*(\d+)\s*集$/.exec(text(row.episode_right_text))?.[1]);
      items.push({ id, title, show_type: null, cell_title: '相关作品', cover_url: row.series_cover,
        episode_count: Number.isSafeInteger(episodeCount) && episodeCount > 0 ? episodeCount : null,
        tags: Array.isArray(row.tags) ? [...new Set(row.tags.map(text).filter(Boolean))] : [] });
    }
  };
  append(initial.relatedDramas);
  let more = initial.hasMoreRelatedDramas;
  // No end flag means the page is usable, but cannot suppress SDK supplementation.
  for (let page = 1; more === true && items.length && page < 10; page++) {
    const before = items.length;
    const url = new URL('/api/detail/related-works', SITE);
    url.search = new URLSearchParams({ series_id: seriesId, exclude_ids: items.map(row => row.id).join(',') });
    if (url.href.length > 8192) break;
    try {
      const { data } = await fetchPage(url.href, queue, { timeout: 5000, referer });
      const result = typeof data === 'string' ? JSON.parse(data) : data;
      if (!Array.isArray(result?.relatedDramas) || result.isSuccess === false) break;
      append(result.relatedDramas);
      if (before === items.length && result.relatedDramas.length) break;
      more = result.hasMoreRelatedDramas;
    } catch { break; }
  }
  const complete = valid && more === false;
  if (!items.length && !complete) return null;
  return { show_type: null, cell_title: '相关作品', items, complete };
}

function episodeUnavailable(sourceUrl) {
  return { success: false, sourceUrl, source_limited: true,
    code: 'EPISODE_COMMENTS_UNAVAILABLE', error: '官网未开放本集评论，请到红果短剧 App 查看。' };
}

function publicDetailsFailure(error, sourceUrl, stage) {
  const base = { success: false, sourceUrl, stage };
  const status = error?.response?.status;
  if (Number.isInteger(status) && status >= 300 && status <= 599) return {
    ...base, code: 'PUBLIC_DETAILS_HTTP', http_status: status,
    retryable: status === 408 || status === 429 || status >= 500, error: `官网请求失败（HTTP ${status}）`,
  };
  if (['ECONNABORTED', 'ETIMEDOUT', 'ERR_CANCELED'].includes(error?.code) || error?.name === 'TimeoutError') {
    return { ...base, code: 'PUBLIC_DETAILS_TIMEOUT', retryable: true, error: '官网请求超时' };
  }
  const network = networkFailure(error?.code);
  if (network) return { ...base, code: 'PUBLIC_DETAILS_NETWORK', network_failure: network, retryable: network !== 'TLS',
    error: { DNS: '官网域名解析失败', CONNECTION: '官网连接失败', TLS: '官网 TLS 校验失败' }[network] };
  return { ...base, code: 'PUBLIC_DETAILS_INVALID', retryable: error?.code === 'ROUTER_DATA_MISSING', error: '官网响应缺少可验证的剧集资料' };
}

function seriesPlayerRedirect(response, seriesId) {
  if (![301, 302, 303, 307, 308].includes(response?.status)) return null;
  try {
    const target = new URL(response.headers.location, SITE);
    if (target.origin !== SITE || target.username || target.password || target.searchParams.has('pc_locked_episode')) return null;
    const path = target.pathname.replace(/\/$/, '');
    const base = `/player/${seriesId}`;
    if (path === base) return { playerId: '' };
    const id = path.slice(base.length + 1);
    if (path.startsWith(base + '/') && isPlayerId(id)) return { playerId: id };
  } catch { /* Reject malformed locations. */ }
  return null;
}

async function fetchPublicDetails(seriesId, vid = '', options = {}) {
  seriesId = String(seriesId || '');
  vid = String(vid || '');
  const reviewsLimit = Number.isInteger(options.reviewsLimit) && options.reviewsLimit > 0 ? options.reviewsLimit : 50;
  if (!/^\d{6,30}$/.test(seriesId) || (vid && !isPlayerId(vid))) return { success: false, error: '仅支持有效的红果剧集和分集编号' };
  const seriesEpisode = !vid && isPlayerId(options.seriesEpisodeId) ? options.seriesEpisodeId : '';
  const url = vid || seriesEpisode ? `${SITE}/player/${seriesId}/${vid || seriesEpisode}` : `${SITE}/detail?series_id=${seriesId}`;
  const queue = vid ? (options.metadata ? 'metadata' : 'discussion') : options.metadata === false ? null : 'metadata';
  const cacheKey = `${url}#${queue}:r${reviewsLimit}${options.withDirectory ? ':directory' : ''}${options.withRelatedWorks ? ':related' : ''}`;
  if (!options.fresh && cache.get(cacheKey)?.expires > Date.now()) return cache.get(cacheKey).data;
  if (pending.has(cacheKey)) return pending.get(cacheKey);
  const request = (async () => {
    let playerId = vid || seriesEpisode;
    let sourceUrl = url;
    let stage = vid ? 'episode_page' : seriesEpisode ? 'series_player_episode' : 'series_page';
    const load = async () => {
      const response = await fetchPage(sourceUrl, queue);
      const data = parsePublicDetails(response.data, seriesId, vid, { reviewsLimit, playerId });
      if (!vid && options.withRelatedWorks) data.webRecommendations = await readRelatedWorks(response.data, seriesId, queue, sourceUrl);
      if (options.withDirectory) {
        try { data.directory = require('./hongguo').parseEpisodeListHtml(response.data, seriesId); }
        catch { data.directory = null; }
      }
      return { ...data, sourceUrl };
    };
    try {
      let data;
      try {
        data = await load();
      } catch (error) {
        const redirect = !vid && !seriesEpisode && seriesPlayerRedirect(error.response, seriesId);
        if (!vid && !seriesEpisode && (redirect || error.code === 'ROUTER_DATA_MISSING' || error.response?.status === 404)) {
          // Build a single same-series request without forwarding redirect parameters.
          playerId = redirect?.playerId || '';
          sourceUrl = `${SITE}/player/${seriesId}` + (playerId ? '/' + playerId : '');
          stage = playerId ? 'series_player_episode' : 'series_player';
        } else if (vid && !isWebEpisodeToken(vid) && error.response?.status === 404) {
          const { resolvePublicPlayerEpisodeId } = require('./hongguo');
          stage = 'episode_directory';
          const resolved = await resolvePublicPlayerEpisodeId(seriesId, vid, {
            episodeIndex: options.episodeIndex, signal: requestTimeoutSignal(9000),
          });
          if (resolved?.unavailable) return episodeUnavailable(url);
          if (!resolved?.playerId) throw error;
          playerId = resolved.playerId;
          sourceUrl = `${SITE}/player/${seriesId}/${playerId}`;
          stage = 'episode_page';
        } else throw error;
        data = await load();
      }
      cache.set(cacheKey, { expires: Date.now() + 30000, data });
      if (cache.size > 64) cache.delete(cache.keys().next().value);
      return data;
    } catch (error) {
      if (vid && error.response?.status === 302) {
        try {
          const redirect = new URL(error.response.headers?.location, SITE);
          const prefix = `/player/${seriesId}/`;
          if (redirect.origin === SITE && !redirect.username && !redirect.password &&
              redirect.pathname.startsWith(prefix) && isPlayerId(redirect.pathname.slice(prefix.length)) &&
              redirect.searchParams.get('pc_locked_episode') === playerId) {
            return episodeUnavailable(sourceUrl);
          }
        } catch (_) {}
      }
      return publicDetailsFailure(error, sourceUrl, stage);
    } finally { pending.delete(cacheKey); }
  })();
  pending.set(cacheKey, request);
  return request;
}

module.exports = { fetchPublicDetails, parsePublicDetails };
