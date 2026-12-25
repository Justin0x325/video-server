// SPDX-License-Identifier: GPL-3.0-only
const { isDirectoryId } = require('./hongguo-episode-id');
const { requestTimeoutSignal, requestContext, managedRequestOperation, RATE_LIMITED, throwIfAborted } = require('./request-signal');
const fs = require('node:fs/promises');
const { constants, lstatSync, linkSync, renameSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fetchPublicDetails } = require('./public-details');
const { isGenericRecommendation } = require('./openhongguo-source');
const { fetchSdkEpisodeDetails } = require('./hongguo');
const { fetchDanmaku, fetchEpisodeComments } = require('./danmaku');
const { downloadIdName, isIdNamedEpisode } = require('./download-names');
const { readEpisodeDirectory } = require('./selection-batch');

const publicId = /^\d{6,30}$/;
const pendingSeries = new Map();
const pendingWrites = new Map();
const { PRIORITY, seriesFields, canFallback } = require('./source-order');
const VERSION = 2;
const VIDEO_DETAIL_SOURCE = 'openhongguo';
const complete = result => ['available', 'unavailable'].includes(result?.status);
const settledDanmaku = value => complete(value) && !value.truncated
  || value?.status === 'partial' && ['page_limit', 'item_limit'].includes(value.stop_reason);
const currentDanmaku = (value, version) => version === VERSION && settledDanmaku(value);
const unsupported = () => ({ status: 'unavailable', code: 'SOURCE_UNSUPPORTED', reason: '当前来源未接入此类公开数据' });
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

function episodeDocument({ source, seriesId, episodeId, episode, details }) {
  return { kind: 'episode', schema_version: VERSION, source, series_id: seriesId, episode_id: episodeId,
    index: Number(episode.vid_index), title: episode.ep_title || episode.title || '', locked: !!episode.locked,
    public: details, fetched_at: new Date().toISOString() };
}

async function loadEpisodePublic(fetchDetails, { seriesId, vid, index, signal, force, episode }) {
  const source = VIDEO_DETAIL_SOURCE;
  let details;
  try {
    // New plans already contain the SDK row. Older pending work may only have its ID.
    details = episode && episode.like_count !== undefined && episode.comment_count !== undefined
      ? { series_id: episode.series_id, episodes: [episode] }
      : await fetchDetails(seriesId, { signal, force });
  } catch (error) {
    throwIfAborted(signal);
    if (error.code === RATE_LIMITED) throw error;
    if (!canFallback(error)) throw Object.assign(new Error('红果分集详情请求失败'),
      { code: 'VIDEO_DETAIL_REQUEST_FAILED', retryable: false });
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

function mergeEpisodeComments(previous, current) {
  if (previous?.source !== 'official' || !previous.items?.length) return current;
  const byId = new Map();
  for (const item of [...previous.items, ...current.items]) {
    const key = item.id || JSON.stringify([item.author, item.created_at, item.content]);
    byId.set(key, item);
  }
  return { ...current, total: current.total ?? previous.total, captured_count: byId.size, items: [...byId.values()] };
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
    total: items.length, captured_count: items.length, source_total: result?.source_total ?? previous?.source_total ?? null, items };
}

const unchangedSidecar = (current, observed) => current.isFile() &&
  ['dev', 'ino', 'mtimeNs', 'ctimeNs', 'size'].every(key => current[key] === observed[key]);

async function readSidecar(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error('元数据目标不是普通文件');
    const text = await handle.readFile('utf8');
    if (!unchangedSidecar(await handle.stat({ bigint: true }), stat)) throw new Error('元数据文件已变化');
    try { return { stat, data: JSON.parse(text) }; }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { stat, data: null };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { stat: null, data: null };
  } finally {
    await handle?.close();
  }
}

async function readSeriesSidecar(file, seriesId, source) {
  const snapshot = await readSidecar(file);
  const previous = snapshot.data;
  if (previous !== null && (previous.kind !== 'series' || previous.series_id !== seriesId || previous.source !== source)) {
    throw new Error('剧目元数据目录冲突');
  }
  return snapshot;
}

// Preserve externally replaced files. Publish complete JSON with an atomic rename.
function writeSidecar(file, snapshot, data, check, beforePublish) {
  const previous = pendingWrites.get(file) || Promise.resolve();
  const writing = previous.catch(() => {}).then(() => publishSidecar(file, snapshot, data, check, beforePublish));
  pendingWrites.set(file, writing);
  return writing.finally(() => { if (pendingWrites.get(file) === writing) pendingWrites.delete(file); });
}

async function publishSidecar(file, snapshot, data, check, beforePublish) {
  const temp = path.join(path.dirname(file), '.hg-metadata-' + randomUUID() + '.tmp');
  check();
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: Boolean(beforePublish) });
    const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (Boolean(current) !== Boolean(snapshot.stat) || current && !unchangedSidecar(current, snapshot.stat))
      throw new Error('元数据文件已变化');
    check();
    const backup = beforePublish?.(lstatSync(temp, { bigint: true }), temp, current);
    if (backup) {
      linkSync(file, backup);
      await syncMetadataDirectory(file);
      const observed = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!observed?.isFile() || !['dev', 'ino', 'mtimeNs', 'size'].every(key => current[key] === observed[key]))
        throw new Error('元数据文件已变化');
      check();
    }
    if (snapshot.stat) renameSync(temp, file);
    else linkSync(temp, file);
    if (beforePublish) await syncMetadataDirectory(file);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

async function syncMetadataDirectory(file) {
  const directory = await fs.open(path.dirname(file), constants.O_DIRECTORY);
  try { await directory.sync(); }
  finally { await directory.close(); }
}

const validRelatedId = id => typeof id === 'string' && /^\d{1,30}$/.test(id);

// Project only public fields. Never persist feed session IDs or signed URL parameters.
function projectRecommendations(recommendations, coverUrl) {
  const items = recommendations?.items;
  return Array.isArray(items) ? {
    show_type: recommendations.show_type,
    cell_title: recommendations.cell_title,
    items: items.filter(item => validRelatedId(item?.id)).map(item => ({
      show_type: item.show_type, cell_title: item.cell_title,
      id: item.id, title: item.title, description: item.description, cover_url: coverUrl(item.cover_url),
      episode_count: item.episode_count, author: item.author, category: item.category, words: item.words,
      ...(Array.isArray(item.tags) && { tags: item.tags }),
    })),
  } : null;
}

// Preserve source order and explicit zero values. Fill gaps only from the same programme.
function supplement(primary, fallback) {
  const merged = { ...primary };
  for (const [key, value] of Object.entries(fallback)) {
    if (merged[key] == null || merged[key] === '') merged[key] = value;
  }
  return merged;
}

function mergeWorks(series, album) {
  if (!series || !album) return series || album || null;
  const rows = new Map(series.seasons.map(row => [row.series_id, row]));
  for (const row of album.seasons) {
    const existing = rows.get(row.series_id);
    rows.set(row.series_id, existing ? supplement(existing, row) : row);
  }
  const seasons = [...rows.values()];
  if (series.id && album.id && series.id !== album.id) {
    // Different official groups may order the same title differently. Store each card once.
    const groups = [series, album].map(({ seasons, ...info }) => ({
      ...info, members: seasons.map(({ series_id, index }) => ({ series_id, index })),
    }));
    return { ...series, seasons, season_count: seasons.length, groups };
  }
  const info = supplement(series, album);
  return { ...info, seasons, season_count: Math.max(seasons.length, series.season_count, album.season_count) };
}

function relatedWorks(seriesId, result, prior, coverUrl) {
  function collection(data) {
    if (!data || (data.id && !validRelatedId(data.id))) return null;
    const rows = data.seasons;
    if (!Array.isArray(rows) || !rows.some(row => row?.series_id === seriesId) ||
        rows.some(row => !validRelatedId(row?.series_id)) || new Set(rows.map(row => row.series_id)).size !== rows.length) return null;
    return {
      id: data.id || null, title: data.title, description: data.description, cover_url: coverUrl(data.cover_url),
      season_count: Number.isSafeInteger(data.season_count) ? Math.max(rows.length, data.season_count) : rows.length,
      seasons: rows.map(row => ({ series_id: row.series_id, title: row.title, index: row.index,
        episode_count: row.episode_count, status: row.status, cover_url: coverUrl(row.cover_url) })),
    };
  }
  const id = result.albumId;
  const series = collection(result.seasons);
  const album = validRelatedId(id) && result.album?.id === id ? collection(result.album) : null;
  const saved = prior?.related_works;
  let oldSeries = collection(saved);
  let oldAlbum = collection(prior?.album);
  if (oldSeries && Array.isArray(saved.groups) && saved.groups.length === 2) {
    const cards = new Map(oldSeries.seasons.map(row => [row.series_id, row]));
    [oldSeries, oldAlbum] = saved.groups.slice(0, 2).map(group => collection({
      ...group, seasons: Array.isArray(group?.members) ? group.members.map(member => {
        const row = cards.get(member?.series_id);
        return row && { ...row, index: member.index };
      }) : null,
    }));
  }
  // Match old groups by their official IDs. A changed ID invalidates the corresponding snapshot.
  if (id && oldAlbum?.id !== id) oldAlbum = null;
  const seriesIdHint = series?.id || (oldAlbum ? null : id);
  if (seriesIdHint && oldSeries?.id !== seriesIdHint) oldSeries = null;

  function refresh(current, saved) {
    if (!current) return saved;
    if (!saved || current.id !== saved.id) return current;
    return current.season_count > current.seasons.length ? mergeWorks(current, saved) : current;
  }
  // A previously merged list has no per-source membership. Keep its verified
  // cards when only one half of that group could be refreshed.
  if (oldSeries?.id && oldSeries.id === id && !oldAlbum && (!series || !album)) {
    const current = series || album;
    if (!current || current.id === id) return mergeWorks(current, oldSeries);
  }
  return mergeWorks(refresh(series, oldSeries), refresh(album, oldAlbum));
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
  const supportsPublic = publicId.test(seriesId) && source === 'hongguo';
  const details = !publicCurrent && supportsPublic
    ? await fetchers.publicDetails(seriesId, '', { reviewsLimit: 1000, withRelatedWorks: true }).catch(() => null) : null;
  const refreshed = publicCurrent ? previous.public : supportsPublic
    ? outcome(details, value => ({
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
  if (supportsPublic && !publicCurrent && refreshed.status === 'available')
    Object.assign(publicInfo, seriesFields(series, publicInfo, coverUrl));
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
  if (document.episodes.length) {
    try {
      const counts = seriesDirectory(document);
      const stated = Number(catalog?.episode_count);
      document.total_episodes = Number.isSafeInteger(stated) ? Math.max(counts.total, stated) : counts.total;
      document.listed_episodes = document.episodes.length;
      document.downloadable_episodes = counts.available.length;
      document.locked_episodes = counts.locked;
    } catch { /* Incomplete upstream directories are rejected before registration. */ }
  }
  if (source === 'hongguo' && fetchers.relations && metadataComplete(document, { source, series_id: seriesId }, 'series')) {
    const prior = options.previousRelations || previous;
    const website = PRIORITY.recommendations.includes('web') && projectRecommendations(details?.webRecommendations, coverUrl);
    const webComplete = website && details.webRecommendations.complete;
    const sdkFirst = PRIORITY.recommendations[0] === 'openhongguo';
    const result = publicCurrent ? {} : await fetchers.relations(seriesId, {
      albumId: series?.related_album_id, signal: options.signal,
      includeRecommendations: PRIORITY.recommendations.includes('openhongguo') && (sdkFirst || !webComplete),
    });
    document.related_works = relatedWorks(seriesId, result, prior, coverUrl);
    const bookId = result.novel?.book_id || series?.novel?.book_id || prior?.novel?.book_id;
    const novel = Object.assign({}, ...[prior?.novel, series?.novel, result.novel].filter(book => bookId && book?.book_id === bookId));
    document.novel = bookId ? { ...novel, cover_url: coverUrl(novel.cover_url) } : null;
    const saved = prior?.recommendations;
    const retained = Array.isArray(saved?.items) ? saved.items.filter(item =>
      item?.id && item.id !== seriesId && !isGenericRecommendation(item.cell_title || saved.cell_title)) : [];
    const preserved = retained.length ? {
      cell_title: retained[0].cell_title || saved.cell_title,
      show_type: retained[0].show_type ?? saved.show_type, items: retained,
    } : null;
    const sdkRecommendations = projectRecommendations(result.recommendations, coverUrl);
    if (sdkFirst && sdkRecommendations) document.recommendations = sdkRecommendations;
    else if (webComplete) document.recommendations = website;
    else if (website?.items.length || (preserved?.cell_title === '相关作品' && preserved.show_type === null)) {
      const preferred = website || preserved;
      const seen = new Set();
      const items = [];
      for (const row of [...preferred.items, ...retained, ...(sdkRecommendations?.items || [])]) {
        if (row.id === seriesId || seen.has(row.id)) continue;
        seen.add(row.id);
        items.push(row);
      }
      document.recommendations = { ...preferred, items };
    } else document.recommendations = sdkRecommendations ?? preserved;
    // Filter after all fallbacks so saved or supplemental cards cannot reintroduce official works.
    if (document.recommendations && document.related_works) {
      const official = new Set(document.related_works.seasons.map(row => row.series_id));
      const recommendations = document.recommendations;
      const items = recommendations.items.filter(row => !official.has(row.id));
      document.recommendations = { ...recommendations, items,
        cell_title: items[0]?.cell_title ?? recommendations.cell_title,
        show_type: items[0]?.show_type ?? recommendations.show_type };
    }
  }
  const report = { public: refreshed.status, ...(catalogStatus && { catalog: catalogStatus }) };
  const unchanged = publicCurrent && Object.entries(document).every(([key, value]) =>
    JSON.stringify(previous[key]) === JSON.stringify(value));
  return { document: { ...document, fetched_at: new Date().toISOString() }, report, unchanged };
}

async function exportSeries(file, options) {
  if (options.preserveMetadata?.('', 'base')) return {};
  const snapshot = await readSeriesSidecar(file, options.seriesId, options.source);
  options.verifyMetadata?.('', 'metadata', file, snapshot);
  const { document, report, unchanged } = await buildSeriesMetadata(options, snapshot.data);
  const ready = metadataComplete(document, { source: options.source, series_id: options.seriesId }, 'series');
  if (document && !unchanged && (ready || !metadataComplete(snapshot.data, { source: options.source, series_id: options.seriesId }, 'series'))) {
    await writeSidecar(file, snapshot, document, options.check);
    if (ready)
      options.onCollected?.('', 'metadata', file, document.fetched_at);
  }
  return report;
}

function episodePartPath(file, part) {
  return part === 'base' ? file : file.replace(/([_.])metadata\.json$/, '$1' + part + '.json');
}

function discussionComplete(part, data) {
  return data?.status === 'available' && (part === 'comments'
    ? data.source === 'official' && data.stop_reason === 'source_end'
    : !data.truncated && ['source_end', 'timeline_end'].includes(data.stop_reason));
}

function episodePartDocument(base, part, data) {
  const { schema_version, series_id, source, episode_id, index } = base;
  return { kind: part, schema_version, series_id, source, episode_id, index,
    [part]: data, fetched_at: new Date().toISOString() };
}

function validateEpisodeSidecar(data, expected, kind) {
  if (kind === 'episode' && data && ['comments', 'danmaku'].some(part => Object.hasOwn(data, part)))
    throw Object.assign(new Error('分集基础元数据格式无效'), { retryable: false });
  if (data !== null && (data.kind !== kind || data.series_id !== expected.series_id || (data.source != null && data.source !== expected.source)
    || data.episode_id !== expected.episode_id || (data.index != null && Number.isSafeInteger(expected.index)
      && Number(data.index) !== expected.index)))
    throw Object.assign(new Error('分集元数据文件归属不匹配'), { code: 'FILE_CONFLICT', retryable: false });
}

function seriesDirectory(data) {
  const episodes = data.episodes.map(episode => {
    const vid = episode.episode_id;
    const suffix = typeof vid === 'string' && vid.slice(data.series_id.length + 1);
    const valid = data.source === 'hongguo' ? isDirectoryId(vid)
      : typeof vid === 'string' && vid.startsWith(data.series_id + ':') &&
        (data.source === 'hema' ? /^\d{1,30}$/.test(suffix) : /^[a-zA-Z0-9_-]{1,200}$/.test(suffix));
    if (typeof vid !== 'string' || !valid || !Number.isSafeInteger(episode.index))
      throw new Error('节目分集目录无效');
    return { vid: episode.episode_id, vid_index: episode.index, locked: episode.locked };
  });
  return readEpisodeDirectory({ series_id: data.series_id, total: data.total_episodes, episodes }, data.series_id);
}

function metadataComplete(data, expected, kind) {
  if (!data) return false;
  try {
    if (kind === 'series') {
      if (data.kind !== kind || data.source !== expected.source || data.series_id !== expected.series_id) return false;
      seriesDirectory(data);
      return expected.source === 'hongguo' ? data.public?.status === 'available' : data.catalog_status === 'available';
    }
    validateEpisodeSidecar(data, expected, kind);
    if (kind === 'episode') return data.public?.status === 'available' ||
      (expected.source !== 'hongguo' && data.public?.status === 'unavailable');
    return discussionComplete(kind, data[kind]) && Array.isArray(data[kind].items);
  } catch { return false; }
}

async function exportEpisode(file, options) {
  const { episode, seriesId, source, savePath, check, signal, fetchers, probeMedia, refresh, stage } = options;
  const episodeId = String(episode.vid);
  const episodeIndex = Number(episode.vid_index);
  const ids = { series_id: seriesId, source, episode_id: episodeId, index: episodeIndex };
  const snapshot = await readSidecar(file);
  validateEpisodeSidecar(snapshot.data, ids, 'episode');
  options.verifyMetadata?.(episodeId, 'metadata', file, snapshot);
  let base = snapshot.data;
  const preserve = part => options.preserveMetadata?.(episodeId, part);
  const supported = supportsEpisodeDiscussion(episode);
  const publicCurrent = !refresh && complete(base?.public) &&
    (!supported || [VIDEO_DETAIL_SOURCE, 'video_detail'].includes(base.public.source));
  const baseCurrent = publicCurrent && base.schema_version === VERSION;
  if (stage === 'details' && !baseCurrent && !preserve('base')) return { needsBase: true };

  const report = {};
  if (stage !== 'details' && !preserve('base') && !baseCurrent) {
    const publicData = publicCurrent ? base.public : supported
      ? await loadEpisodePublic(fetchers.videoDetail, { seriesId, vid: episodeId, index: episodeIndex, signal, episode })
      : unsupported();
    base = episodeDocument({ source, seriesId, episodeId, episode, details: keepSuccessful(base?.public, publicData) });
    if (publicCurrent && snapshot.data.fetched_at) base.fetched_at = snapshot.data.fetched_at;
    await writeSidecar(file, snapshot, base, check);
    if (publicData.status === 'available' || !supported && publicData.status === 'unavailable')
      options.onCollected?.(episodeId, 'metadata', file, base.fetched_at);
    report.public = publicData.status;
  }
  const baseReady = preserve('base') || complete(base?.public);
  if (stage === 'base' || !baseReady) return { complete: !!baseReady, report };

  const parts = await Promise.allSettled(['comments', 'danmaku'].map(async part => {
    if (preserve(part)) return true;
    const target = episodePartPath(file, part);
    const previous = await readSidecar(target);
    validateEpisodeSidecar(previous.data, ids, part);
    options.verifyMetadata?.(episodeId, part, target, previous);
    const old = previous.data?.[part];
    const settled = part === 'comments' ? complete(old) && (!fetchers.comments || old.source === 'official')
      : currentDanmaku(old, previous.data?.schema_version);
    if (!refresh && settled) return true;

    const { batchId, taskId } = requestContext() || {};
    const data = await managedRequestOperation({ batchId, taskId, operation: 'metadata', queue: 'discussion', signal },
      async () => {
        const previous = refresh ? null : old;
        if (!supported) return unsupported();
        if (part === 'comments') return legacyComments(fetchers, { seriesId, episodeId, episodeIndex, signal, previous });
        const media = await probeMedia?.(savePath).catch(() => null);
        const result = await fetchers.danmaku({ seriesId, vid: episodeId, durationSeconds: media?.duration_seconds,
          signal: AbortSignal.any([signal, requestTimeoutSignal(120000)].filter(Boolean)),
          fresh: refresh || Boolean(old && old.status !== 'pending'),
        }).catch(() => null);
        return buildDanmaku(previous, result);
      });
    const document = episodePartDocument(base || { ...ids, schema_version: VERSION }, part, data);
    const ready = metadataComplete(document, ids, part);
    if (!refresh || ready || !metadataComplete(previous.data, ids, part)) {
      await writeSidecar(target, previous, document, check);
      if (ready) options.onCollected?.(episodeId, part, target, document.fetched_at);
    }
    report[part] = data.status;
    if (refresh) return ready || data.status === 'unavailable';
    return part === 'comments' ? complete(data) : settledDanmaku(data);
  }));
  const failure = parts.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return { complete: parts.every(result => result.value), report };
}

async function legacyComments(fetchers, { seriesId, episodeId, episodeIndex, signal, previous, resume, checkpoint }) {
  const fetchComments = fetchers.comments;
  const readPreview = () => fetchers.publicDetails(seriesId, episodeId, {
    episodeIndex, reviewsLimit: 1000,
  }).catch(() => null).then(result => publicEpisodeOutcome(result,
    value => value.episode_reviews && publicReviews(value.episode_reviews, true), '官网未提供本集的公开评论'));
  if (!fetchComments) return readPreview();
  return fetchComments({ seriesId, vid: episodeId, signal, resume, checkpoint }).catch(() => null).then(async result => {
    const current = buildEpisodeComments(result, episodeId);
    if (current.status !== 'available' && previous?.source === 'official' && previous.items?.length)
      return mergeEpisodeComments(previous, { ...current, status: 'partial' });
    if (current.status === 'available' || current.items.length) return current;
    const preview = previous?.items?.length ? previous : await readPreview();
    if (!preview.items?.length) return current;
    return { ...current, total: current.total ?? preview.total, status: 'partial',
      captured_count: preview.items.length, items: preview.items, source: preview.source || 'web' };
  });
}

async function exportDownloadMetadata(options) {
  const { savePath, episode, check, signal } = options;
  const seriesId = String(episode?.series_id || '');
  if (!seriesId || !episode?.vid || !path.isAbsolute(savePath) || !/\.mp4$/i.test(savePath)) return;
  const source = publicId.test(seriesId) ? 'hongguo' : seriesId.includes(':') ? seriesId.split(':', 1)[0] : 'unknown';
  const input = {
    ...options, seriesId, source, check() { signal?.throwIfAborted(); check(); },
    fetchers: options.fetchers || {
      relations: require('./openhongguo-source').fetchSeriesRelations,
      publicDetails: fetchPublicDetails, videoDetail: fetchSdkEpisodeDetails, comments: fetchEpisodeComments, danmaku: fetchDanmaku,
    },
  };
  input.check();
  const idNamed = isIdNamedEpisode(savePath, seriesId, episode.vid, episode.vid_index);
  const episodeFile = savePath.replace(/\.mp4$/i, idNamed ? '_metadata.json' : '.metadata.json');
  const seriesFile = path.join(path.dirname(savePath), idNamed ? `${downloadIdName(seriesId)}_metadata.json` : 'series.metadata.json');
  if (input.stage === 'details') {
    const result = await exportEpisode(episodeFile, input);
    if (result.complete && !input.preserveMetadata?.('', 'base')) {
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
  buildEpisodeComments, mergeEpisodeComments, buildDanmaku, loadEpisodePublic, readSidecar, writeSidecar, episodePartPath,
  episodeDocument, episodePartDocument, validateEpisodeSidecar, discussionComplete, metadataComplete, syncMetadataDirectory, legacyComments };
