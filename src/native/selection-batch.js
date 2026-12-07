const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { safeErrorText } = require('./error-text');
const { normalizeDownloadQuality } = require('./download-quality');
const { downloadIdName } = require('./download-names');

async function readSelectionManifest(file) {
  const limit = 32 * 1024 * 1024;
  const stat = await fs.promises.stat(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('选剧清单超过 32 MB 或不是普通文件');
  const bytes = await fs.promises.readFile(file);
  if (bytes.length > limit) throw new Error('选剧清单超过 32 MB');
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('选剧清单不是有效的 JSON 文件'); }
  if (manifest?.version !== 1 || !Array.isArray(manifest.items)) throw new Error('请选择版本 1 的选剧清单');
  const items = await cleanSelection(manifest.items);
  return { items, quality: normalizeDownloadQuality(manifest.quality ?? 'auto'), name: path.basename(file) };
}

async function cleanSelection(items) {
  const { normalizeSelectionItem, mergeSelectionItems } = await import('./selection-model.mjs');
  if (!Array.isArray(items) || !items.length) throw new Error('请选择至少一部短剧');
  if (items.some(item => !normalizeSelectionItem(item))) throw new Error('选剧清单包含无效的剧集或来源');
  return mergeSelectionItems([], items);
}

async function freeDownloadBytes(root) {
  let directory = path.resolve(root);
  for (;;) {
    try {
      const { bsize, bavail } = await fs.promises.statfs(directory, { bigint: true });
      const bytes = Number(bsize * bavail);
      return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
    } catch (error) {
      const parent = path.dirname(directory);
      if (error.code !== 'ENOENT' || parent === directory) return null;
      directory = parent;
    }
  }
}

function summarizeSelection(rows, selected) {
  const totals = { selected, pending: 0, completed: 0, queued: 0, locked: 0, localFiles: 0, errors: 0 };
  let estimatedBytes = 0;
  for (const row of rows) {
    if (row.error) { totals.errors++; continue; }
    for (const key of ['pending', 'completed', 'queued', 'locked', 'localFiles']) totals[key] += row[key] || 0;
    if (row.pending > 0) estimatedBytes += row.estimatedBytes ?? NaN;
  }
  const estimated = !totals.errors && !totals.localFiles && totals.pending > 0 && Number.isSafeInteger(estimatedBytes);
  return { ...totals, estimatedBytes: estimated ? estimatedBytes : null };
}

function readEpisodeDirectory(detail, seriesId) {
  if (String(detail?.series_id) !== seriesId || !Array.isArray(detail.episodes) || !detail.episodes.length)
    throw new Error('来源未返回有效分集目录');
  const vids = new Set(), indices = new Set();
  let lastEpisode = 0;
  const available = detail.episodes.filter(episode => {
    const vid = String(episode?.vid ?? '').trim();
    const index = Number(episode?.vid_index);
    if (episode?.series_id != null && String(episode.series_id) !== seriesId) throw new Error('来源返回了不属于本剧的分集');
    if (!vid || !Number.isSafeInteger(index) || index < 1 || vids.has(vid) || indices.has(index))
      throw new Error('来源返回的分集编号不完整或重复');
    vids.add(vid);
    indices.add(index);
    lastEpisode = Math.max(lastEpisode, index);
    return !episode.locked;
  });
  const stated = [detail.total, detail.episode_count].map(Number).filter(Number.isSafeInteger);
  return { available, total: Math.max(lastEpisode, ...stated), locked: detail.episodes.length - available.length };
}

async function prepareSelection(items, { root, quality, resolve, classify, describe, cancelled = () => false, onProgress }) {
  const entries = await cleanSelection(items);
  const plans = [], rows = [];
  for (const item of entries) {
    if (cancelled()) break;
    try {
      const detail = await resolve(item);
      const { available, total, locked } = readEpisodeDirectory(detail, item.seriesId);
      const grouped = classify ? await classify(item, detail) : item;
      const destination = { root, source: item.source, category: grouped.category, genre: grouped.genre };
      const seriesTitle = detail.series_title || item.title;
      const status = describe({ seriesId: item.seriesId, seriesTitle, episodes: available, destination });
      const row = { ...item, category: grouped.category, genre: grouped.genre, title: seriesTitle,
        needsCategoryLookup: grouped.needsCategoryLookup === true,
        total, locked, downloadable: available.length, ...status };
      rows.push(row);
      if (available.length) plans.push({ row, detail, available, destination });
    } catch (error) {
      rows.push({ ...item, error: safeErrorText(error.message) });
    }
    onProgress?.({ checked: rows.length, total: entries.length });
  }
  return { summary: { root, quality, rows, totals: summarizeSelection(rows, entries.length), freeBytes: await freeDownloadBytes(root) }, plans };
}

async function submitSelection(plan, { enqueue, tasks, cancelled = () => false, storageError = () => null, onProgress }) {
  const rows = plan.summary.rows.filter(row => row.error), taskIds = [];
  let processed = 0;
  for (const { row, detail, available, destination } of plan.plans) {
    if (cancelled() || storageError()) break;
    try {
      const queued = await enqueue({ seriesId: row.seriesId, seriesTitle: row.title, cover: detail.cover, episodes: available,
        quality: plan.summary.quality, selectionDestination: destination }, detail);
      if (tasks) {
        const vids = new Set(available.map(episode => String(episode.vid)));
        const matching = tasks().filter(task => String(task.hongguoInfo?.series_id) === row.seriesId && vids.has(String(task.hongguoInfo?.vid)));
        for (const task of matching) taskIds.push(task.id);
        if (matching.length !== vids.size) throw new Error('无法跟踪全部分集下载任务');
      }
      rows.push({ ...row, queued });
    } catch (error) {
      rows.push({ ...row, error: safeErrorText(error.message) });
    }
    processed++;
    if (onProgress) {
      onProgress({ checked: processed, total: plan.plans.length });
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  return { rows, taskIds, error: storageError(), remaining: plan.plans.length - processed,
    unsubmitted: plan.plans.slice(processed).map(({ row }) => row.title) };
}

function createSelectionDirectory(root, directory) {
  const relative = path.relative(root, directory);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) throw new Error('分类目录无效');
  fs.mkdirSync(root, { recursive: true });
  let current = fs.realpathSync(root);
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try { fs.mkdirSync(current); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = fs.lstatSync(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('分类目录包含链接或同名文件');
  }
  return current;
}

function selectionFolderSuffix(seriesId) {
  return createHash('sha256').update(seriesId).digest('hex').slice(0, 12);
}

function indexSelectionDirectories(root) {
  const sources = new Map();
  const directories = directory => {
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== directory) return [];
      return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => path.join(directory, entry.name));
    } catch { return []; }
  };
  return (source, seriesId, classified = true) => {
    const key = `${source}/${classified}`;
    if (!sources.has(key)) {
      const byName = new Map();
      sources.set(key, byName);
      let sourceRoot;
      try { sourceRoot = path.join(fs.realpathSync(root), source); } catch { return []; }
      const register = directory => {
        const name = path.basename(directory);
        const idNamed = classified && /^(?:\d{1,30}$|(?:xifan|hema)%3A)/.test(name);
        const suffix = name.match(/-([a-f0-9]{12})$/)?.[1];
        if (!idNamed && !suffix) return false;
        const lookup = idNamed ? `id:${name}` : `legacy:${suffix}`;
        const matches = byName.get(lookup) || [];
        matches.push(directory);
        byName.set(lookup, matches);
        return true;
      };
      for (const category of directories(sourceRoot)) {
        if (!classified) { register(category); continue; }
        for (const entry of directories(category)) {
          if (!register(entry)) for (const nested of directories(entry)) register(nested);
        }
      }
    }
    const byName = sources.get(key);
    return [...(byName.get(`id:${downloadIdName(seriesId)}`) || []),
      ...(byName.get(`legacy:${selectionFolderSuffix(seriesId)}`) || [])];
  };
}

module.exports = { cleanSelection, readSelectionManifest, readEpisodeDirectory, prepareSelection, submitSelection, createSelectionDirectory, selectionFolderSuffix, indexSelectionDirectories };
