const fs = require('node:fs/promises');
const path = require('node:path');
const { readFileIdentityAsync, sameFileObject } = require('./file-identity');

function temporaryBelongsToDestination(temporary, destination) {
  const directory = path.dirname(temporary);
  return path.isAbsolute(destination) && path.dirname(directory) === path.dirname(destination)
    && /^\.hongguo-download-[A-Za-z0-9]{6}$/.test(path.basename(directory))
    && ['input.enc.tmp', 'decoded.mp4'].includes(path.basename(temporary));
}

async function syncDirectory(directory) {
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function matchingIdentity(file, expected) {
  try {
    const current = await readFileIdentityAsync(file);
    if (current.mtimeNs === expected.mtimeNs && sameFileObject(expected, current)) return current;
    throw new Error('视频文件与发布前的校验记录不匹配，已保留原文件');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function recoverDownloadPublication(destination, receipt, { publishPending = true, beforeLink = () => {} } = {}) {
  if (!receipt || receipt.destination !== destination || !receipt.identity?.contentHash
    || !temporaryBelongsToDestination(receipt.temporary, destination)) return null;
  let identity = await matchingIdentity(destination, receipt.identity);
  if (!identity && publishPending && await matchingIdentity(receipt.temporary, receipt.identity)) {
    beforeLink();
    // Both names are on the output volume. Linking publishes the verified inode without replacing a destination.
    await fs.link(receipt.temporary, destination);
    identity = await matchingIdentity(destination, receipt.identity);
  }
  if (!identity) return null;
  await syncDirectory(path.dirname(destination));
  return { identity, actualQuality: receipt.actualQuality };
}

async function publishDownloadFile(temporary, destination, actualQuality, persistReceipt, beforeLink) {
  if (!temporaryBelongsToDestination(temporary, destination)) throw new Error('下载暂存文件与目标目录不匹配');
  const handle = await fs.open(temporary, 'r+');
  try { await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(path.dirname(temporary));
  const identity = await readFileIdentityAsync(temporary);
  const receipt = { temporary, destination, identity, actualQuality };
  persistReceipt(receipt);
  const verified = await recoverDownloadPublication(destination, receipt, { beforeLink });
  if (!verified) throw new Error('下载暂存文件已不可用');
  return verified;
}

module.exports = { publishDownloadFile, recoverDownloadPublication };
