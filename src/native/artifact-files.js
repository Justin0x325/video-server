// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');
const { selectionSource } = require('./selection-model.mjs');

function relativeArtifactPath(root, file) {
  const rel = path.relative(root, file);
  if (!rel || path.isAbsolute(rel) || rel.split(path.sep).some(part => part === '..')) {
    throw new Error('成品路径不在输出目录内');
  }
  return rel;
}

function artifactFingerprint(stat) {
  return { size: Number(stat.size), identity: {
    device: String(stat.dev), inode: String(stat.ino), mtimeNs: String(stat.mtimeNs),
  } };
}

function sameArtifactFingerprint(expected, observed) {
  return expected?.size === observed.size && ['device', 'inode', 'mtimeNs']
    .every(key => expected.identity[key] === observed.identity[key]);
}

function checkMetadataSnapshot(root, file, snapshot, record) {
  const relativePath = relativeArtifactPath(root, file);
  if (!snapshot.stat) return;
  const observed = artifactFingerprint(snapshot.stat);
  const expected = record && { size: record.size, identity: JSON.parse(record.identity) };
  const owned = record?.relative_path === relativePath && ['ready', 'invalid'].includes(record.status) &&
    expected.identity.inode === observed.identity.inode && expected.identity.device === observed.identity.device;
  // A damaged registered inode can be repaired. Preserve externally substituted files and valid edits.
  if (record && (!owned || snapshot.data !== null && !sameArtifactFingerprint(expected, observed)) ||
    snapshot.data === null && !owned)
    throw Object.assign(new Error('元数据文件归属无法确认或已被外部替换，已保留原文件'), { retryable: false });
}

function inspectFile(root, relativePath) {
  const file = path.join(root, relativePath);
  if (relativeArtifactPath(root, file) !== relativePath) throw new Error('成品相对路径无效');
  const realRoot = fs.realpathSync(root);
  if (fs.realpathSync(file) !== path.join(realRoot, relativePath)) throw new Error('成品路径含符号链接');
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('成品不是常规文件');
  return { file, ...artifactFingerprint(stat) };
}

function artifactRecord(root, file, { seriesId, episodeId = '', index = null, kind }) {
  const source = selectionSource(seriesId);
  if (!source) throw new Error('成品来源无效');
  const relativePath = relativeArtifactPath(root, file);
  const { size, identity } = inspectFile(root, relativePath);
  return { source, seriesId, episodeId, index, kind, relativePath, size, identity };
}

function currentArtifact(root, row) {
  if (row?.status !== 'ready') return false;
  try {
    const { size, identity } = inspectFile(root, row.relative_path);
    const recorded = JSON.parse(row.identity);
    return size === row.size && Object.keys(identity).every(key => identity[key] === recorded[key]);
  } catch { return false; }
}

function legacyDiscussionReady(root, row, part) {
  if (!row || row.representation !== 'legacy' || !row.episode_id) return null;
  try {
    const { discussionComplete, validateEpisodeSidecar } = require('./download-metadata');
    const data = JSON.parse(fs.readFileSync(path.join(root, row.relative_path), 'utf8'));
    validateEpisodeSidecar(data, { source: row.source, series_id: row.series_id,
      episode_id: row.episode_id, index: row.episode_index }, 'episode');
    return discussionComplete(part, data[part]) ? row : null;
  } catch { return null; }
}

function episodeArtifacts(root, file, { seriesId, episodeId, index }, state) {
  const { episodePartPath, discussionComplete, validateEpisodeSidecar } = require('./download-metadata');
  const source = selectionSource(seriesId);
  if (!source) return [];
  const ids = { series_id: seriesId, source, episode_id: episodeId, index };
  const artifacts = [];
  for (const part of ['base', 'comments', 'danmaku']) {
    const kind = part === 'base' ? 'metadata' : part;
    const previous = state?.getArtifact(source, seriesId, episodeId, kind);
    if (currentArtifact(root, previous)) continue;
    try {
      const filename = episodePartPath(file, part);
      const record = artifactRecord(root, filename, { seriesId, episodeId, index, kind });
      const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
      validateEpisodeSidecar(data, ids, part === 'base' ? 'episode' : part);
      const ready = part === 'base' ? data.public?.status === 'available' ||
        (source !== 'hongguo' && data.public?.status === 'unavailable') : discussionComplete(part, data[part]);
      if (!ready) continue;
      const combined = part === 'base' && (data.comments || data.danmaku);
      // Older rows used "legacy" to signify that all three sections had already completed.
      if (combined && !(discussionComplete('comments', data.comments) && discussionComplete('danmaku', data.danmaku))) continue;
      artifacts.push({ ...record, representation: combined ? 'legacy' : 'split' });
    } catch {}
  }
  return artifacts;
}

function deleteArtifactFile(root, row) {
  try {
    const file = path.resolve(root, row.relative_path);
    if (relativeArtifactPath(root, file) !== row.relative_path) throw new Error('成品相对路径无效');
    const current = inspectFile(root, row.relative_path);
    if (current.size !== row.size || JSON.stringify(current.identity) !== row.identity) throw new Error('成品身份已变化');
    fs.unlinkSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

module.exports = { artifactFingerprint, sameArtifactFingerprint, checkMetadataSnapshot, relativeArtifactPath, artifactRecord, currentArtifact, legacyDiscussionReady, deleteArtifactFile, episodeArtifacts };
