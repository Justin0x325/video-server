// SPDX-License-Identifier: GPL-3.0-only
const { requestTimeoutSignal } = require('./request-signal');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fetchPublicDetails } = require('./public-details');
const { fetchAppEpisodeDetails } = require('./hongguo');
const { fetchDanmaku, fetchEpisodeComments } = require('./danmaku');
const { downloadIdName, isIdNamedEpisode } = require('./download-names');

const publicId = /^\d{6,30}$/;
const pendingSeries = new Map();
const VERSION = 2;
const VIDEO_DETAIL_SOURCE = 'video_detail';
const complete = result => ['available', 'unavailable'].includes(result?.status);
const settledDanmaku = value => complete(value) && !value.truncated
  || value?.status === 'partial' && ['page_limit', 'item_limit'].includes(value.stop_reason);
const currentDanmaku = (value, version) => version === VERSION && settledDanmaku(value);
const unsupported = () => ({ status: 'unavailable', reason: '当前来源未接入此类公开数据' });
const keepSuccessful = (previous, latest) => previous?.status === 'available' && latest.status !== 'available' ? previous : latest;

function supportsEpisodeDiscussion(episode) {
  return publicId.test(episode?.series_id) && publicId.test(episode?.vid);
}

function publicUrl(value, normalizeHongguoCover = false) {
  try {
    const input = normalizeHongguoCover && typeof value === 'string' ? value.trim().replace(/^\/\//, 'https://') : value;
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (normalizeHongguoCover) {
      const isHeic = /\.heic$/i.test(url.pathname);
      const isSignedCover = /-reading-sign\.fqnovelpic\.com$/i.test(url.hostname);
      const isNovelPic = /(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(url.hostname)
        && url.pathname.startsWith('/novel-pic/') && url.pathname.includes('~');
      if (isNovelPic && (isHeic || isSignedCover)) {
        return `https://p3-novel.byteimg.com${url.pathname.split('~', 1)[0]}~tplv-shrink:640:0.image`;
      }
      if (isHeic) return null;
    }
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function outcome(result, fields) {
  if (result?.success || result?.partial) {
    return { status: result.partial ? 'partial' : 'available', ...fields(result) };
  }
  if (result?.source_limited) return { status: 'unavailable', code: 'EPISODE_COMMENTS_UNAVAILABLE', reason: '官网未公开本集数据' };
  if (['PUBLIC_DETAILS_HTTP', 'PUBLIC_DETAILS_TIMEOUT', 'PUBLIC_DETAILS_NETWORK', 'PUBLIC_DETAILS_INVALID'].includes(result?.code)) {
    const { code, error: reason, http_status, stage, retryable, network_failure } = result;
    return { status: 'error', code, reason, http_status, stage, retryable, network_failure };
  }
  return { status: 'error', reason: '公开数据读取失败' };
}

function publicEpisodeOutcome(result, fields, missing) {
  if (!result?.success) return outcome(result, fields);
  const value = fields(result);
  return value ? { status: 'available', ...value } : { status: 'unavailable', code: 'EPISODE_FIELD_UNAVAILABLE', reason: missing };
}

function publicReviews(reviews, preview = false) {
  const total = reviews?.total ?? null;
  const items = (reviews?.items || []).map(item => ({ ...item, avatar: publicUrl(item.avatar) }));
  return { total, limited: preview || total != null && total > items.length, items };
}

function commentCount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

async function loadEpisodePublic(fetchDetails, { seriesId, vid, index, signal }) {
  const source = VIDEO_DETAIL_SOURCE;
  let details;
  try {
    details = await fetchDetails(seriesId, { signal });
  } catch (error) {
    return { status: 'error', source, code: 'VIDEO_DETAIL_REQUEST_FAILED', reason: '红果分集详情请求失败',
      ...(Number.isInteger(error?.status) && { http_status: error.status }),
      ...(error?.networkFailure && { network_failure: error.networkFailure }) };
  }
  const hasIndex = Number.isSafeInteger(index) && index > 0;
  const row = details?.series_id === seriesId && Array.isArray(details.episodes) &&
    details.episodes.find(item => item?.vid === vid && (!hasIndex || item.vid_index === index));
  if (!row) return { status: 'error', source, code: 'VIDEO_DETAIL_EPISODE_MISMATCH', reason: '红果分集详情与已下载分集不一致' };
  const likes = row.like_count ?? null;
  const comments = row.comment_count ?? null;
  if (likes === null && comments === null) {
    return { status: 'unavailable', source, code: 'EPISODE_FIELD_UNAVAILABLE', reason: '红果分集详情未提供点赞数和评论数' };
  }
  return { status: 'available', source, like_count: likes, comment_count: comments };
}

function buildEpisodeComments(result, vid) {
  const pages = result?.pages || [];
  const items = [];
  const seen = new Set();
  let total = null;
  let received = 0;
  for (const page of pages) {
    total = commentCount((page.common_list_info ?? page).total) ?? total;
    received += page.data_list.length;
    for (const row of page.data_list) {
      const { common, comment_id: rawId, stat } = row?.comment || {};
      const content = common?.content?.text;
      if (String(common?.status) !== '1' || String(common.group_id) !== vid ||
          typeof content !== 'string' || !content.trim()) continue;
      const id = typeof rawId === 'string' && /^\d{1,30}$/.test(rawId) ? rawId : String(commentCount(rawId) ?? '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const user = common.user_info?.base_info;
      const created = commentCount(common.create_timestamp);
      items.push({ ...(id && { id }),
        author: typeof user?.user_name === 'string' ? user.user_name.slice(0, 200) : '',
        avatar: publicUrl(user?.user_avatar), content: content.slice(0, 20000),
        created_at: created && created < 1e12 ? created * 1000 : created,
        likes: commentCount(stat?.digg_count), replies: commentCount(stat?.reply_count), rating: null,
      });
    }
  }
  const stopReason = result?.stop_reason ?? 'request_error';
  const available = result?.success && ['source_end', 'page_limit'].includes(stopReason);
  return { status: available ? 'available' : pages.length ? 'partial' : 'error', source: 'official',
    total, limited: stopReason !== 'source_end' || total != null && total > items.length,
    pages: pages.length, received_count: received, captured_count: items.length, stop_reason: stopReason, items };
}

function buildDanmaku(previous, result) {
  const current = outcome(result, value => ({
    truncated: Boolean(value.truncated), items: value.items || [],
  }));
  const previousItems = previous?.items || [];
  const latestItems = current.items || [];
  const fallbackKey = item => `${Number(item.time).toFixed(3)}|${item.text}`;
  const ids = new Map();
  const noIds = new Map();
  const known = new Set();
  for (const item of [...previousItems, ...latestItems]) {
    const key = fallbackKey(item);
    if (item.id) {
      ids.set(item.id, { ...ids.get(item.id), ...item });
      known.add(key);
    } else noIds.set(key, item);
  }
  const items = [...ids.values(), ...[...noIds.entries()].filter(([key]) => !known.has(key)).map(([, item]) => item)]
    .sort((a, b) => a.time - b.time);
  if (current.truncated || current.status === 'error' && items.length) current.status = 'partial';
  return { ...current, ...(current.status === 'partial' && { truncated: true }),
    pages: result?.pages ?? null, received_count: result?.received ?? null, stop_reason: result?.stop_reason ?? null,
    total: items.length, captured_count: items.length, source_total: null, items };
}

async function readSidecar(file) {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    if (!stat.isFile()) throw new Error('元数据目标不是普通文件');
    const text = await fs.readFile(file, 'utf8');
    try { return { stat, data: JSON.parse(text) }; }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { stat, data: null };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { stat: null, data: null };
  }
}

async function readSeriesSidecar(file, seriesId, source) {
  const snapshot = await readSidecar(file);
  const previous = snapshot.data;
  if (previous && (previous.kind !== 'series' || previous.series_id !== seriesId || previous.source !== source)) {
    throw new Error('剧目元数据目录冲突');
  }
  return snapshot;
}

// Preserve externally replaced files. Publish complete JSON with an atomic rename.
async function writeSidecar(file, snapshot, data, check) {
  const temp = path.join(path.dirname(file), '.hg-metadata-' + randomUUID() + '.tmp');
  check();
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const current = await fs.lstat(file, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (Boolean(current) !== Boolean(snapshot.stat) || current && (
      !current.isFile() || ['dev', 'ino', 'mtimeNs', 'ctimeNs', 'size'].some(key => current[key] !== snapshot.stat[key])
    )) throw new Error('元数据文件已变化');
    check();
    if (snapshot.stat) await fs.rename(temp, file);
    else await fs.link(temp, file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

async function buildSeriesMetadata(options, previous) {
  const { series, seriesId, source, fetchers, fetchSeries, refresh, catalogRefreshed } = options;
  const catalogSupported = ['xifan', 'hema'].includes(source);
  const registeredCatalog = Array.isArray(series?.tags) && typeof series?.completion_status === 'string';
  const catalog = catalogSupported && !registeredCatalog && previous?.catalog_status !== 'available' && fetchSeries
    ? await fetchSeries(seriesId).catch(() => null) : series;
  const catalogReady = Array.isArray(catalog?.tags) && typeof catalog?.completion_status === 'string';
  const coverUrl = value => publicUrl(value, source === 'hongguo');
  const episodes = (series?.episodes || catalog?.episodes || []).map(item => ({
    episode_id: String(item.vid), index: item.vid_index, title: item.title || '',
    locked: item.locked === true, web_available: item.web_available ?? null,
    cover_url: coverUrl(item.cover), content_type: item.content_type || '',
  }));
  const publicCurrent = !refresh && previous?.schema_version === VERSION && complete(previous.public);
  const refreshed = publicCurrent ? previous.public : publicId.test(seriesId) && source === 'hongguo'
    ? outcome(await fetchers.publicDetails(seriesId, '', { reviewsLimit: 1000 }).catch(() => null), value => ({
      title: value.title || '', description: value.description, cover_url: coverUrl(value.cover),
      tags: value.tags, cast: value.cast?.map(person => ({ ...person, avatar: publicUrl(person.avatar) })),
      total_episodes: value.total_episodes, published_at: value.published_at,
      web_accessible_episodes: value.web_accessible_episodes, record_number: value.record_number,
      series_group_id: value.series_group_id, rank_label: value.rank_label, heat: value.heat,
      completion_status: value.completion_status, episode_label: value.episode_label,
      rating: value.rating, rating_count: value.rating_count, like_count: value.like_count,
      favorite_count: value.favorite_count,
      reviews: publicReviews(value.reviews),
    })) : unsupported();
  if (!refresh && refreshed.status === 'error' && complete(previous?.public)) return { report: { public: 'error' } };
  const publicInfo = refresh ? keepSuccessful(previous?.public, refreshed) : refreshed;
  const tags = publicInfo.tags ?? (catalogReady ? catalog.tags : previous?.tags) ?? [];
  const completion = publicInfo.completion_status ?? (catalogReady ? catalog.completion_status : previous?.completion_status) ?? 'unknown';
  const catalogStatus = catalogSupported ? (catalogReady ? 'available' : previous?.catalog_status || 'error') : undefined;
  const document = {
    kind: 'series', schema_version: VERSION, series_id: seriesId, source,
    title: publicInfo.title || series?.series_title || catalog?.series_title || previous?.title || options.episode?.series_title || '',
    cover_url: publicInfo.cover_url ?? coverUrl(series?.cover || catalog?.cover) ?? previous?.cover_url ?? null,
    total_episodes: catalogRefreshed && series?.total != null ? series.total
      : publicInfo.total_episodes ?? series?.total ?? catalog?.episode_count ?? previous?.total_episodes ?? null,
    content_type: series?.content_type || previous?.content_type || '',
    tags, completion_status: completion, catalog_status: catalogStatus,
    episodes: episodes.length ? episodes : previous?.episodes || [], public: publicInfo,
  };
  const report = { public: refreshed.status, ...(catalogStatus && { catalog: catalogStatus }) };
  const unchanged = publicCurrent && Object.entries(document).every(([key, value]) =>
    JSON.stringify(previous[key]) === JSON.stringify(value));
  return { document: { ...document, fetched_at: new Date().toISOString() }, report, unchanged };
}

async function exportSeries(file, options) {
  if (options.preserveMetadata?.('')) return {};
  const snapshot = await readSeriesSidecar(file, options.seriesId, options.source);
  const { document, report, unchanged } = await buildSeriesMetadata(options, snapshot.data);
  if (document && !unchanged) await writeSidecar(file, snapshot, document, options.check);
  return report;
}

async function exportEpisode(file, options) {
  const { episode, seriesId, source, quality, savePath, check, signal, fetchers, probeMedia, fileFingerprint,
    sourceProvider, refresh, stage } = options;
  const writeBase = stage !== 'details';
  const writeDetails = stage !== 'base';
  const episodeId = String(episode.vid);
  if (options.preserveMetadata?.(episodeId)) return { complete: true };
  const episodeIndex = Number(episode.vid_index);
  const snapshot = await readSidecar(file);
  const previous = snapshot.data;
  if (previous && (previous.kind !== 'episode' || previous.series_id !== seriesId || previous.episode_id !== episodeId)) {
    throw new Error('分集元数据文件冲突');
  }
  if (!writeBase && !previous) return { needsBase: true };
  const fingerprint = fileFingerprint || null;
  const mediaCurrent = !refresh && previous?.media && previous.media.file_fingerprint === fingerprint;
  const danmakuCurrent = !refresh && currentDanmaku(previous?.danmaku, previous?.schema_version);
  const supported = supportsEpisodeDiscussion(episode);
  const usePublic = !refresh && complete(previous?.public) && (!supported || previous.public.source === VIDEO_DETAIL_SOURCE);
  if (!writeBase && (!usePublic || probeMedia && !mediaCurrent)) return { needsBase: true };
  const fetchComments = supported && fetchers.comments;
  const useComments = !refresh && complete(previous?.comments) && (!fetchComments || previous.comments.source === 'official');
  const baseCurrent = previous?.quality === (quality || null) && previous.source_provider === (sourceProvider || null)
    && (!probeMedia || mediaCurrent) && usePublic;
  if ((!writeBase || baseCurrent) && (!writeDetails || danmakuCurrent && useComments)) return { complete: true };
  let details;
  const readDetails = () => details ??= fetchers.publicDetails(seriesId, episodeId, {
    episodeIndex, reviewsLimit: 1000,
  }).catch(() => null);
  const publicData = !writeBase || usePublic ? previous.public : supported
    ? loadEpisodePublic(fetchers.videoDetail, { seriesId, vid: episodeId, index: episodeIndex, signal })
    : unsupported();
  const readPreview = () => readDetails().then(result => publicEpisodeOutcome(result,
    value => value.episode_reviews && publicReviews(value.episode_reviews, true), '官网未提供本集的公开评论'));
  const initialDiscussion = () => supported ? { status: 'pending' } : unsupported();
  let comments = writeDetails ? (useComments ? previous.comments : unsupported()) : previous?.comments ?? initialDiscussion();
  if (writeDetails && !useComments && supported) {
    comments = fetchComments ? fetchComments({ seriesId, vid: episodeId, signal }).catch(() => null).then(async result => {
      const current = buildEpisodeComments(result, episodeId);
      const previousComments = previous?.comments;
      if (current.status !== 'available' && previousComments?.source === 'official' && previousComments.items?.length) {
        const byId = new Map();
        for (const item of [...previousComments.items, ...current.items]) {
          const key = item.id || JSON.stringify([item.author, item.created_at, item.content]);
          byId.set(key, item);
        }
        return { ...current, status: 'partial', total: current.total ?? previousComments.total,
          captured_count: byId.size, items: [...byId.values()] };
      }
      if (current.status === 'available' || current.items.length) return current;
      const preview = previous?.comments?.items?.length ? previous.comments : await readPreview();
      if (!preview.items?.length) return current;
      return { ...current, total: current.total ?? preview.total, status: 'partial',
        captured_count: preview.items.length, items: preview.items, source: preview.source || 'web' };
    }) : readPreview();
  }
  const media = writeBase && !mediaCurrent && probeMedia ? probeMedia(savePath).catch(() => null)
    .then(info => info && { ...info, file_fingerprint: fingerprint }) : previous?.media || null;
  let danmaku = previous?.danmaku ?? initialDiscussion();
  if (writeDetails && !danmakuCurrent) {
    danmaku = supported ? Promise.resolve(media).then(info => fetchers.danmaku({ seriesId, vid: episodeId, durationSeconds: info?.duration_seconds,
      signal: AbortSignal.any([signal, requestTimeoutSignal(120000)].filter(Boolean)),
      fresh: refresh || Boolean(previous?.danmaku && previous.danmaku.status !== 'pending'),
    })).catch(() => null).then(result => buildDanmaku(previous?.danmaku, result)) : unsupported();
  }
  const [resolvedPublic, resolvedComments, resolvedDanmaku, resolvedMedia] = await Promise.all([publicData, comments, danmaku, media]);
  const document = {
    kind: 'episode', schema_version: writeDetails ? VERSION : previous?.schema_version ?? VERSION,
    series_id: seriesId, source, episode_id: episodeId, index: episode.vid_index,
    title: episode.ep_title || episode.title || '', video: path.basename(savePath), quality: quality || null,
    source_provider: sourceProvider || null, media: resolvedMedia || (refresh && previous?.media?.file_fingerprint === fingerprint ? previous.media : null),
    public: keepSuccessful(previous?.public, resolvedPublic),
    comments: refresh ? keepSuccessful(previous?.comments, resolvedComments) : resolvedComments, danmaku: resolvedDanmaku,
    fetched_at: new Date().toISOString(),
  };
  const updated = writeBase ? document : {
    ...previous, schema_version: VERSION, comments: document.comments, danmaku: document.danmaku, fetched_at: document.fetched_at,
  };
  await writeSidecar(file, snapshot, updated, check);
  return {
    complete: (!writeBase || complete(document.public) && (!probeMedia || Boolean(document.media)))
      && (!writeDetails || complete(document.comments) && settledDanmaku(document.danmaku)),
    report: {
      ...(writeBase && { public: resolvedPublic.status, media: resolvedMedia ? 'available' : probeMedia ? 'error' : 'unavailable' }),
      ...(writeDetails && { comments: resolvedComments.status, danmaku: resolvedDanmaku.status }),
    },
  };
}

async function exportDownloadMetadata(options) {
  const { savePath, episode, check, signal } = options;
  const seriesId = String(episode?.series_id || '');
  if (!seriesId || !episode?.vid || !path.isAbsolute(savePath) || !/\.mp4$/i.test(savePath)) return;
  const source = publicId.test(seriesId) ? 'hongguo' : seriesId.includes(':') ? seriesId.split(':', 1)[0] : 'unknown';
  const input = {
    ...options, seriesId, source, check() { signal?.throwIfAborted(); check(); },
    fetchers: options.fetchers || {
      publicDetails: fetchPublicDetails, videoDetail: fetchAppEpisodeDetails, comments: fetchEpisodeComments, danmaku: fetchDanmaku,
    },
  };
  input.check();
  const idNamed = isIdNamedEpisode(savePath, seriesId, episode.vid, episode.vid_index);
  const episodeFile = savePath.replace(/\.mp4$/i, idNamed ? '_metadata.json' : '.metadata.json');
  const seriesFile = path.join(path.dirname(savePath), idNamed ? `${downloadIdName(seriesId)}_metadata.json` : 'series.metadata.json');
  if (input.stage === 'details') {
    const result = await exportEpisode(episodeFile, input);
    if (result.complete && !input.preserveMetadata?.('')) {
      const { data } = await readSeriesSidecar(seriesFile, seriesId, source);
      if (!complete(data?.public)) return { episode: result.report, complete: false, needsBase: true };
    }
    return { episode: result.report, complete: result.complete, needsBase: result.needsBase };
  }
  const seriesJobs = options.seriesJobs || pendingSeries;
  if (!seriesJobs.has(seriesFile)) {
    let writing = exportSeries(seriesFile, input);
    if (!options.seriesJobs) writing = writing.finally(() => seriesJobs.delete(seriesFile));
    seriesJobs.set(seriesFile, writing);
  }
  const results = await Promise.allSettled([
    seriesJobs.get(seriesFile), exportEpisode(episodeFile, input),
  ]);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const [{ value: series }, { value: episodeResult }] = results;
  return { series, episode: episodeResult.report,
    complete: episodeResult.complete && Object.values(series).every(status => ['available', 'unavailable'].includes(status)),
  };
}

module.exports = { buildSeriesMetadata, exportDownloadMetadata, supportsEpisodeDiscussion,
  buildEpisodeComments, buildDanmaku, loadEpisodePublic, readSidecar, writeSidecar };
