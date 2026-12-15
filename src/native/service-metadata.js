// SPDX-License-Identifier: GPL-3.0-only
const hongguo = require('./hongguo');
const { readEpisodeDirectory } = require('./selection-batch');
const { fetchPublicDetails } = require('./public-details');
const { buildSeriesMetadata, loadEpisodePublic } = require('./download-metadata');
const { throwIfAborted } = require('./request-signal');

async function readSeriesMetadata({ source, seriesId, directory, refresh = false }) {
  const details = source === 'hongguo'
    ? await fetchPublicDetails(seriesId, '', { reviewsLimit: 50, withDirectory: !directory, fresh: refresh })
    : null;
  if (details && !details.success) throw Object.assign(new Error(details.error), { code: details.code });
  const series = directory || (details?.directory?.complete ? details.directory : await hongguo.fetchEpisodeList(seriesId, { metadata: source !== 'hongguo' }));
  readEpisodeDirectory(series, seriesId);
  const { document } = await buildSeriesMetadata({
    source, seriesId, series, catalogRefreshed: refresh, fetchers: { publicDetails: async () => details },
  });
  return document;
}

async function readEpisodeMetadata({ source, seriesId, episodeId, episode, signal, force, basic }) {
  if (!episode) {
    const directory = await hongguo.fetchEpisodeList(seriesId, { signal, metadata: source !== 'hongguo' });
    readEpisodeDirectory(directory, seriesId);
    episode = directory.episodes.find(row => String(row.vid) === episodeId);
    if (!episode) throw Object.assign(new Error('该剧目录中未找到指定分集'), { code: 'EPISODE_NOT_FOUND' });
  }
  const index = Number(episode.vid_index);
  const details = basic || (source === 'hongguo'
    ? await loadEpisodePublic(hongguo.fetchAppEpisodeDetails, { seriesId, vid: episodeId, index, signal, force })
    : { status: 'unavailable', reason: '来源仅提供分集目录' });
  throwIfAborted(signal);
  return { kind: 'episode', schema_version: 2, source, series_id: seriesId, episode_id: episodeId,
    index, title: episode.ep_title || episode.title || '', locked: !!episode.locked,
    public: details, fetched_at: new Date().toISOString() };
}

module.exports = { readSeriesMetadata, readEpisodeMetadata };
