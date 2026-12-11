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

function inspectFile(root, relativePath) {
  const file = path.join(root, relativePath);
  const realRoot = fs.realpathSync(root);
  if (fs.realpathSync(file) !== path.join(realRoot, relativePath)) throw new Error('成品路径含符号链接');
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('成品不是常规文件');
  return { file, size: Number(stat.size), identity: {
    device: String(stat.dev), inode: String(stat.ino), mtimeNs: String(stat.mtimeNs),
  } };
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

function deleteArtifactFile(root, row) {
  try {
    const file = path.resolve(root, row.relative_path);
    if (relativeArtifactPath(root, file) !== row.relative_path) throw new Error('成品相对路径无效');
    const current = inspectFile(root, row.relative_path);
    if (current.size !== row.size || JSON.stringify(current.identity) !== row.identity) throw new Error('成品身份已变化');
    fs.unlinkSync(file);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

module.exports = { artifactRecord, currentArtifact, deleteArtifactFile };
