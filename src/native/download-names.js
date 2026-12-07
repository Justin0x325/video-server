// SPDX-License-Identifier: GPL-3.0-only
const path = require('node:path');
const { createHash } = require('node:crypto');

function downloadIdName(value) {
  const id = String(value ?? '');
  if (!/^[a-z0-9_-]+(?::[a-z0-9_-]+)*$/i.test(id)) return '';
  const name = id.replace(/[:A-Z]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return name.length <= 200 ? name : `${name.slice(0, 135)}~${createHash('sha256').update(id).digest('hex')}`;
}

function idEpisodeFilename(index, vid) {
  const name = downloadIdName(vid);
  if (!name || !Number.isSafeInteger(Number(index)) || Number(index) < 1) return '';
  return `${Number(index)}_${name}.mp4`;
}

function isIdNamedEpisode(file, seriesId, vid, index) {
  return typeof file === 'string' && path.basename(path.dirname(file)) === downloadIdName(seriesId)
    && path.basename(file) === idEpisodeFilename(index, vid);
}

module.exports = { downloadIdName, idEpisodeFilename, isIdNamedEpisode };
