const fs = require('node:fs');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { createHash } = require('node:crypto');

const SAMPLE_BYTES = 16 * 1024;

// Metadata drift is common; sample three regions so same-inode rewrites still change the receipt.
function contentHash(file, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return '';
  const chunk = Math.min(size, SAMPLE_BYTES);
  const starts = size <= chunk ? [0]
    : [0, Math.floor((size - chunk) / 2), size - chunk];
  const buffer = Buffer.allocUnsafe(chunk);
  const fd = fs.openSync(file, 'r');
  try {
    const hash = createHash('sha256').update(String(size));
    for (const start of starts) {
      const length = Math.min(chunk, size - start);
      const read = fs.readSync(fd, buffer, 0, length, start);
      hash.update(String(start)).update(buffer.subarray(0, read));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function readFileIdentity(file, { content = true } = {}) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('下载视频不是普通文件');
  const size = Number(stat.size);
  const identity = {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    birthtimeNs: stat.birthtimeNs == null ? '' : String(stat.birthtimeNs),
  };
  if (content) identity.contentHash = contentHash(file, size);
  return identity;
}

async function contentHashAsync(file, size) {
  if (!Number.isSafeInteger(size) || size <= 0) return '';
  const chunk = Math.min(size, SAMPLE_BYTES);
  const starts = size <= chunk ? [0]
    : [0, Math.floor((size - chunk) / 2), size - chunk];
  const buffer = Buffer.allocUnsafe(chunk);
  const handle = await fsp.open(file, 'r');
  try {
    const hash = createHash('sha256').update(String(size));
    for (const start of starts) {
      const length = Math.min(chunk, size - start);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      hash.update(String(start)).update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function readFileIdentityAsync(file, { content = true } = {}) {
  const stat = await fsp.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('下载视频不是普通文件');
  const size = Number(stat.size);
  const identity = {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    birthtimeNs: stat.birthtimeNs == null ? '' : String(stat.birthtimeNs),
  };
  if (content) identity.contentHash = await contentHashAsync(file, size);
  return identity;
}

function sameFileObject(a, b) {
  if (a === null) return b === null;
  if (!b) return false;
  if (a.dev !== b.dev || a.ino !== b.ino || a.size !== b.size) return false;
  return !a.contentHash || !b.contentHash || a.contentHash === b.contentHash;
}

// ctime/mtime can change without replacing the file; destructive actions still require the full identity.
function fileIdentityStillSameObject(identity, file) {
  try {
    const current = readFileIdentity(file, { content: false });
    if (!sameFileObject(identity, current)) return false;
    if (!identity.contentHash) return true;
    if (current.mtimeNs === identity.mtimeNs && current.ctimeNs === identity.ctimeNs
      && current.birthtimeNs === identity.birthtimeNs) return true;
    return sameFileObject(identity, readFileIdentity(file));
  } catch (_) { return false; }
}

function legacyFileMatches(task, file) {
  try {
    const started = Number(task.startTime);
    const ended = Number(task.endTime);
    if (!Number.isFinite(started) || started <= 0 || !Number.isFinite(ended) || ended < started) return false;
    const stat = fs.lstatSync(file);
    const birth = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
    return stat.isFile() && !stat.isSymbolicLink() && birth >= started - 2000 && birth <= ended + 2000;
  } catch (_) { return false; }
}

function validateDirectoryIdentity(identity, file) {
  try {
    const stat = fs.lstatSync(identity.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.device
      || fs.realpathSync(identity.directory) !== identity.directory
      || fs.realpathSync(path.dirname(file)) !== identity.directory) throw new Error();
    // shortcut: same path+device can be a fresh replacement; the inode disambiguates on stable-ID filesystems.
    if (Number.isSafeInteger(identity.ino) && identity.ino > 0
      && Number.isSafeInteger(stat.ino) && stat.ino > 0
      && stat.ino !== identity.ino) throw new Error();
  } catch (_) { throw new Error('下载目录不可用或挂载已变化，已保留文件和任务记录；请确认原目录后重试'); }
}

module.exports = { readFileIdentity, readFileIdentityAsync, sameFileObject, fileIdentityStillSameObject, legacyFileMatches, validateDirectoryIdentity };
