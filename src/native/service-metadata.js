// SPDX-License-Identifier: GPL-3.0-only
const hongguo = require('./hongguo');
const { readEpisodeDirectory } = require('./selection-batch');
const { fetchPublicDetails } = require('./public-details');
const { buildSeriesMetadata } = require('./download-metadata');
const { RATE_LIMITED, throwIfAborted } = require('./request-signal');

async function readSeriesMetadata({ source, seriesId, directory, refresh = false }) {
  const details = source === 'hongguo'
    ? await fetchPublicDetails(seriesId, '', { reviewsLimit: 1000, withDirectory: !directory, fresh: refresh })
    : null;
  if (details && !details.success) throw Object.assign(new Error(details.error), { code: details.code });
  const series = directory || (details?.directory?.complete ? details.directory : await hongguo.fetchEpisodeList(seriesId, { metadata: source !== 'hongguo' }));
  readEpisodeDirectory(series, seriesId);
  const { document } = await buildSeriesMetadata({
    source, seriesId, series, catalogRefreshed: refresh, fetchers: { publicDetails: async () => details },
  });
  return document;
}

async function readEpisodeMetadata({ source, seriesId, episodeId, signal }) {
  let directory;
  if (source === 'hongguo') {
    try {
      const details = await hongguo.fetchAppEpisodeDetails(seriesId, { signal });
      readEpisodeDirectory(details, seriesId);
      directory = details;
    } catch (error) {
      throwIfAborted(signal);
      if ([RATE_LIMITED, 'ERR_CANCELED', 'SECURITY_BLOCKED'].includes(error?.code)) throw error;
    }
  }
  if (!directory) {
    directory = await hongguo.fetchEpisodeList(seriesId, { metadata: source !== 'hongguo' });
    readEpisodeDirectory(directory, seriesId);
  }
  const episode = directory.episodes.find(row => String(row.vid) === episodeId);
  if (!episode) throw Object.assign(new Error('该剧目录中未找到指定分集'), { code: 'EPISODE_NOT_FOUND' });
  return {
    source, seriesId, episodeId, index: Number(episode.vid_index), title: episode.title || '',
    locked: episode.locked === true, likeCount: episode.like_count ?? null,
  };
}

module.exports = { readSeriesMetadata, readEpisodeMetadata };
