// SPDX-License-Identifier: GPL-3.0-only
// Public player tokens are opaque and cannot be used as numeric discussion group IDs.
const isWebEpisodeToken = value => typeof value === 'string' && /^v[0-9]{1,10}_[A-Za-z0-9_-]{8,128}$/.test(value);
const isPlayerId = value => /^\d{6,30}$/.test(value) || isWebEpisodeToken(value);
const isDirectoryId = value => /^\d{1,30}$/.test(value) || isWebEpisodeToken(value);

module.exports = { isWebEpisodeToken, isPlayerId, isDirectoryId };
