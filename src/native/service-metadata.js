// SPDX-License-Identifier: GPL-3.0-only
const hongguo = require('./hongguo');
const { readEpisodeDirectory } = require('./selection-batch');
const { fetchPublicDetails } = require('./public-details');
const { buildSeriesMetadata } = require('./download-metadata');

async function readSeriesMetadata({ source, seriesId, directory, refresh = false }) {
  const details = source === 'hongguo'
    ? await fetchPublicDetails(seriesId, '', { reviewsLimit: 1000, withDirectory: !directory, fresh: refresh })
    : null;
  if (details && !details.success) throw Object.assign(new Error(details.error), { code: details.code });
  const series = directory || (details?.directory?.complete ? details.directory : await hongguo.fetchEpisodeList(seriesId));
  readEpisodeDirectory(series, seriesId);
  const { document } = await buildSeriesMetadata({
    source, seriesId, series, catalogRefreshed: refresh, fetchers: { publicDetails: async () => details },
  });
  return document;
}

async function readEpisodeMetadata({ source, seriesId, episodeId, signal }) {
  const directory = source === 'hongguo'
    ? await hongguo.fetchAppEpisodeDetails(seriesId, { signal })
    : await hongguo.fetchEpisodeList(seriesId);
  readEpisodeDirectory(directory, seriesId);
  const episode = directory.episodes.find(row => String(row.vid) === episodeId);
  if (!episode) throw Object.assign(new Error('该剧目录中未找到指定分集'), { code: 'EPISODE_NOT_FOUND' });
  return {
    source, seriesId, episodeId, index: Number(episode.vid_index), title: episode.title || '',
    locked: episode.locked === true, likeCount: episode.like_count ?? null,
  };
}

module.exports = { readSeriesMetadata, readEpisodeMetadata };
