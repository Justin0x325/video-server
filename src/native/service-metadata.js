// SPDX-License-Identifier: GPL-3.0-only
const { isWebEpisodeToken } = require('./hongguo-episode-id');
const hongguo = require('./hongguo');
const { readEpisodeDirectory } = require('./selection-batch');
const { fetchPublicDetails } = require('./public-details');
const { buildSeriesMetadata, episodeDocument, loadEpisodePublic, metadataComplete } = require('./download-metadata');
const { fromSources } = require('./source-order');
const { throwIfAborted } = require('./request-signal');

async function readSeriesMetadata({ source, seriesId, directory, refresh = false, previousRelations }) {
  if (!['hongguo', 'xifan', 'hema'].includes(source))
    throw Object.assign(new Error('当前来源不支持节目详情'), { code: 'SOURCE_UNSUPPORTED', retryable: false });
  let series = directory;
  // Only share the SDK response within this lookup, never with the persisted directory.
  const sdkDetail = {};
  let details = source === 'hongguo'
    ? await fetchPublicDetails(seriesId, '', { reviewsLimit: 50, withDirectory: !directory, withRelatedWorks: true, fresh: refresh })
    : null;
  if ((details?.retryable && details.code === 'PUBLIC_DETAILS_INVALID') || details?.http_status === 404) {
    // When both landing pages lack data, use the player link for a verified episode of this same series.
    series ||= await hongguo.fetchEpisodeList(seriesId, { metadata: true, force: refresh, sdkDetail });
    const { available } = readEpisodeDirectory(series, seriesId);
    const episode = available.find(item => item.web_available !== false);
    if (episode) details = await fetchPublicDetails(seriesId, '', {
      reviewsLimit: 50, withRelatedWorks: true, fresh: refresh, seriesEpisodeId: String(episode.vid),
    });
  }
  if (details && !details.success) throw Object.assign(new Error(details.error), { code: details.code, retryable: details.retryable });
  series ||= await hongguo.fetchEpisodeList(seriesId, { metadata: true, force: refresh, webDirectory: details?.directory, sdkDetail });
  if (series?.source === 'openhongguo' && Number(details?.total_episodes) > series.episodes?.length)
    throw Object.assign(new Error('节目分集目录不完整'), { code: 'UPSTREAM_INCOMPLETE_METADATA' });
  readEpisodeDirectory(series, seriesId);
  const { document } = await buildSeriesMetadata({
    source, seriesId, series, catalogRefreshed: refresh, previousRelations,
    fetchers: { publicDetails: async () => details, relations: (id, options) =>
      require('./openhongguo-source').fetchSeriesRelations(id, { ...options, sdkDetail }) },
  });
  if (!metadataComplete(document, { source, series_id: seriesId }, 'series'))
    throw Object.assign(new Error('上游未返回完整节目基础信息或分集目录'), { code: 'UPSTREAM_INCOMPLETE_METADATA' });
  return document;
}

function webEpisodeDetails(page) {
  const likes = page.episode_like_count ?? null;
  const comments = page.episode_reviews?.total ?? null;
  if (likes === null && comments === null)
    return { status: 'unavailable', source: 'web', code: 'EPISODE_FIELD_UNAVAILABLE', reason: '官网未提供分集统计' };
  return { status: 'available', source: 'web', like_count: likes, comment_count: comments };
}

async function readEpisodeMetadata({ source, seriesId, episodeId, episode, signal, force, basic }) {
  const web = source === 'hongguo' && isWebEpisodeToken(episodeId);
  let page;
  if (web && (!basic || !episode)) {
    page = await fetchPublicDetails(seriesId, episodeId, { metadata: true, fresh: force, withDirectory: !episode });
    throwIfAborted(signal);
    if (!page.success) throw Object.assign(new Error(page.error), { code: page.code, retryable: page.retryable });
  }
  if (!episode) {
    const directory = web ? page.directory : await hongguo.fetchEpisodeList(seriesId, { signal, force, metadata: true });
    readEpisodeDirectory(directory, seriesId);
    episode = directory.episodes.find(row => String(row.vid) === episodeId);
    if (!episode) throw Object.assign(new Error('该剧目录中未找到指定分集'), { code: 'EPISODE_NOT_FOUND' });
  }
  const index = Number(episode.vid_index);
  let details = basic;
  if (!details && source === 'hongguo') {
    let missing;
    details = await fromSources('episode', {
      openhongguo: async () => {
        const result = await loadEpisodePublic(hongguo.fetchSdkEpisodeDetails, { seriesId, vid: episodeId, index, signal, force, episode });
        if (result.status === 'available') return result;
        if (result.status === 'unavailable') missing = result;
        throw Object.assign(new Error(result.reason), { code: result.code, status: result.http_status });
      },
      web: async () => {
        page ||= await fetchPublicDetails(seriesId, episodeId, { metadata: true, fresh: force, episodeIndex: index });
        if (page.success) return webEpisodeDetails(page);
        if (missing && page.source_limited) return missing;
        throw Object.assign(new Error(page.error), { code: page.code, retryable: page.retryable });
      },
    }, { pinned: web ? 'web' : undefined, signal });
  }
  details ||= { status: 'unavailable', code: 'SOURCE_UNSUPPORTED', reason: '来源仅提供分集目录' };
  throwIfAborted(signal);
  if (details.status === 'error')
    throw Object.assign(new Error(details.reason), { code: details.code, retryable: details.retryable });
  return episodeDocument({ source, seriesId, episodeId, episode, details });
}

module.exports = { readSeriesMetadata, readEpisodeMetadata };
