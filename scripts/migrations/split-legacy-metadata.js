// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { parseArgs, isDeepStrictEqual } = require('node:util');
const { createNodeDownloadPlatform } = require('../../src/native/node-download-platform');
const { selectionSource } = require('../../src/native/selection-model.mjs');
const { downloadIdName, idEpisodeFilename } = require('../../src/native/download-names');
const { artifactFingerprint, sameArtifactFingerprint, artifactRecord, relativeArtifactPath } = require('../../src/native/artifact-files');
const { episodePartPath, validateEpisodeSidecar, discussionComplete, metadataComplete } = require('../../src/native/download-metadata');

const BACKUP = '.metadata-migration-backup';
const PARTS = ['comments', 'danmaku'];
const BASE_FILE = /(?:[_.]metadata)\.json$/;
const DISCUSSION_FILE = /([_.])(comments|danmaku)\.json$/;
const INLINE_BACKUP = /([_.]metadata)\.combined\.json$/;

function pathUnder(root, file, createDirectory = false) {
  const rel = relativeArtifactPath(root, file);
  const parts = rel.split(path.sep);
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    if (createDirectory) {
      try { fs.mkdirSync(parent, { mode: 0o700 }); syncDirectory(parent); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error('父目录不可用或含符号链接');
  }
  return true;
}

function sameSnapshot(a, b) {
  return a === b || !!(a && b && a.ctimeNs === b.ctimeNs && sameArtifactFingerprint(a, b));
}

function snapshot(root, file) {
  if (!pathUnder(root, file)) return null;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error('不是普通文件');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    const stat = { ...artifactFingerprint(before), ctimeNs: before.ctimeNs };
    if (!sameSnapshot(stat, { ...artifactFingerprint(after), ctimeNs: after.ctimeNs }))
      throw new Error('文件在读取期间发生变化');
    return { bytes, stat, data: JSON.parse(bytes.toString('utf8')) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function syncDirectory(file) {
  const fd = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publish(root, file, bytes, previous) {
  pathUnder(root, file, true);
  const temp = path.join(path.dirname(file), '.metadata-migrate-' + randomUUID());
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    const staged = snapshot(root, temp);
    if (!staged || !staged.bytes.equals(bytes)) throw new Error('暂存文件验证失败');
    if (!sameSnapshot(previous?.stat, snapshot(root, file)?.stat)) throw new Error('目标文件在迁移期间发生变化');
    if (previous) fs.renameSync(temp, file);
    else fs.linkSync(temp, file);
    syncDirectory(file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const result = snapshot(root, file);
  if (!result?.bytes.equals(bytes)) throw new Error('发布文件验证失败');
  return result;
}

function* filenames(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* filenames(file);
    else if ((entry.isFile() || entry.isSymbolicLink()) &&
      (BASE_FILE.test(entry.name) || DISCUSSION_FILE.test(entry.name) || INLINE_BACKUP.test(entry.name))) yield file;
  }
}

function dateOf(...values) {
  for (const value of values) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) continue;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return null;
}

const combined = data => data?.kind === 'episode' && PARTS.some(part => Object.hasOwn(data, part));
const discussionData = (kind, data) => Array.isArray(data?.items) && (data.items.length > 0 || discussionComplete(kind, data));
const blocked = row => row && ['deleted', 'deleting'].includes(row.status);
const storedFingerprint = row => row && { size: row.size, identity: JSON.parse(row.identity) };
const matchesRow = (row, file, snap) => row?.relative_path === file && sameArtifactFingerprint(storedFingerprint(row), snap.stat);

function movedOriginalMatches(root, archiveFile, archive, row) {
  const directory = path.dirname(archiveFile);
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith('.original-')) continue;
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || !sameArtifactFingerprint(storedFingerprint(row), artifactFingerprint(stat))) continue;
    if (snapshot(root, file)?.bytes.equals(archive.bytes)) return true;
  }
  return false;
}

function idsFor(data, row, file) {
  const seriesId = data?.series_id;
  const source = selectionSource(seriesId);
  if (!source || (data.source != null && data.source !== source)) throw new Error('元数据来源或节目 ID 无效');
  if (data.kind === 'series') {
    if (data.episode_id || (row && row.episode_id !== '')) throw new Error('节目元数据含分集标识');
    return { source, seriesId, episodeId: '', index: null };
  }
  const episodeId = data.episode_id;
  const valid = source === 'hongguo' ? /^\d{6,30}$/ : source === 'hema' ? /^hema:\d{1,30}:\d{1,30}$/ : /^xifan(?::[A-Za-z0-9_-]{1,200}){3}$/;
  if (!['episode', ...PARTS].includes(data.kind) || typeof episodeId !== 'string' || !valid.test(episodeId) ||
      source !== 'hongguo' && episodeId.slice(0, episodeId.lastIndexOf(':')) !== seriesId)
    throw new Error('分集标识与节目不匹配');
  const number = Number(/^\d+(?=_)/.exec(path.basename(file))?.[0]);
  const index = Number(data.index ?? row?.episode_index ??
    (path.basename(file) === idEpisodeFilename(number, episodeId).replace(/\.mp4$/, '_metadata.json') ? number : NaN));
  if (!Number.isSafeInteger(index) || index < 1 || row?.episode_index != null && row.episode_index !== index)
    throw new Error('无法确认分集集号');
  return { source, seriesId, episodeId, index };
}

function verifyData(data, ids, kind) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('成品 JSON 格式无效');
  if (!ids.episodeId) {
    if (kind !== 'metadata' || data.kind !== 'series' || data.series_id !== ids.seriesId ||
        data.source !== ids.source || data.episode_id) throw new Error('节目元数据归属不匹配');
    return;
  }
  validateEpisodeSidecar(data, { source: ids.source, series_id: ids.seriesId, episode_id: ids.episodeId, index: ids.index },
    kind === 'metadata' ? 'episode' : kind);
  if (kind !== 'metadata' && (!data[kind] || typeof data[kind] !== 'object' || Array.isArray(data[kind])))
    throw new Error('缺少分集讨论数据');
}

function artifactStatus(data, ids, kind) {
  return metadataComplete(data, { source: ids.source, series_id: ids.seriesId, episode_id: ids.episodeId, index: ids.index },
    kind === 'metadata' ? (ids.episodeId ? 'episode' : 'series') : kind) ? 'ready' : 'partial';
}

function targets(original, ids, file, recordedAt) {
  const { comments, danmaku, ...fields } = original;
  const fieldsWithIds = { schema_version: original.schema_version ?? 2, source: ids.source,
    series_id: ids.seriesId, ...(ids.episodeId && { episode_id: ids.episodeId, index: ids.index }) };
  const mergedAt = dateOf(original.fetched_at, recordedAt);
  const hasBase = !ids.episodeId || original.kind === 'episode' && (
    fields.public?.status === 'available' || (ids.source !== 'hongguo' && fields.public?.status === 'unavailable') ||
    [fields.public?.like_count, fields.public?.comment_count].some(Number.isFinite) ||
    (typeof fields.title === 'string' && fields.title.trim()) || typeof fields.locked === 'boolean' ||
    [fields.media, fields.video].some(value => value && typeof value === 'object' && Object.keys(value).length));
  const result = hasBase ? [{ kind: 'metadata', file, data: { ...(ids.episodeId ? fields : original), ...fieldsWithIds },
    collectedAt: dateOf(fields.public?.fetched_at, mergedAt) }] : [];
  for (const [kind, data] of Object.entries({ comments, danmaku })) {
    if (!ids.episodeId || !discussionData(kind, data)) continue;
    const collectedAt = dateOf(data.fetched_at, mergedAt);
    result.push({ kind, file: episodePartPath(file, kind),
      data: { ...fieldsWithIds, kind, [kind]: data, fetched_at: collectedAt }, collectedAt });
  }
  return result;
}

function migrate(db, root, dryRun, stats) {
  const columns = db.prepare('PRAGMA table_info(artifacts)').all();
  if (!columns.length) throw new Error('数据库中没有 artifacts 成果台账');
  const hasTime = columns.some(column => column.name === 'collected_at');
  if (!dryRun && !hasTime) db.exec('ALTER TABLE artifacts ADD COLUMN collected_at TEXT');
  const lookup = db.prepare("SELECT * FROM artifacts WHERE source=? AND series_id=? AND episode_id=? AND kind=? AND kind IN ('metadata','comments','danmaku')");
  const basePath = file => file.replace(INLINE_BACKUP, '$1.json').replace(DISCUSSION_FILE, '$1metadata.json');
  const listed = new Map();
  for (const row of db.prepare("SELECT * FROM artifacts WHERE kind IN ('metadata','comments','danmaku')").iterate()) {
    const rel = basePath(row.relative_path);
    const rows = listed.get(rel) || [];
    rows.push(row);
    listed.set(rel, rows);
  }
  const relative = file => relativeArtifactPath(root, file);
  const archiveDir = path.join(root, BACKUP);
  const archiveStat = fs.lstatSync(archiveDir, { throwIfNoEntry: false });
  if (archiveStat && !archiveStat.isDirectory()) throw new Error('归档目录不可用或含符号链接');
  const candidates = new Set();
  if (archiveStat) for (const file of filenames(archiveDir)) candidates.add(basePath(path.relative(archiveDir, file)));
  for (const file of listed.keys()) candidates.add(file);
  for (const file of filenames(root)) candidates.add(basePath(relative(file)));
  const put = !dryRun && db.prepare(`INSERT INTO artifacts
    (source,series_id,episode_id,kind,episode_index,relative_path,size,identity,status,collected_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,series_id,episode_id,kind) DO UPDATE SET
    episode_index=excluded.episode_index,relative_path=excluded.relative_path,size=excluded.size,
    identity=excluded.identity,status=excluded.status,collected_at=excluded.collected_at`);
  const retire = !dryRun && db.prepare(`UPDATE artifacts SET status='deleted' WHERE source=? AND series_id=? AND episode_id=? AND kind='metadata'`);

  for (const rel of candidates) {
    let transaction = false;
    try {
      const listedRows = listed.get(rel) || [];
      const file = path.join(root, rel);
      if (rel !== relative(file) || !BASE_FILE.test(file)) throw new Error('台账基础文件路径无效');
      const readPrior = filename => {
        const archived = path.join(archiveDir, relative(filename));
        return { filename, archived, active: snapshot(root, filename), archive: snapshot(root, archived) };
      };
      const base = readPrior(file);
      const inline = !combined(base.active?.data) && !combined(base.archive?.data) &&
        snapshot(root, file.replace(/\.json$/, '.combined.json'));
      if (inline && !combined(inline.data)) throw new Error('旧备份不是历史合并文件');
      const previous = new Map([['metadata', base]]);
      let original = combined(base.active?.data) ? base.active : inline || base.archive || base.active;
      if (!original || original.data.kind !== 'series') {
        for (const kind of PARTS) {
          const prior = readPrior(episodePartPath(file, kind));
          previous.set(kind, prior);
          original ||= prior.active || prior.archive;
        }
      }
      if (!original) {
        if (listedRows.length && listedRows.every(blocked)) { stats.skipped++; continue; }
        throw new Error('找不到元数据文件及归档');
      }
      const indexed = listedRows.find(row => Number.isSafeInteger(row.episode_index)) ?? listedRows[0];
      const ids = idsFor(original.data, indexed, file);
      const key = [ids.source, ids.seriesId, ids.episodeId];
      const baseRow = lookup.get(...key, 'metadata');
      if (listedRows.some(row => row.source !== ids.source || row.series_id !== ids.seriesId || row.episode_id !== ids.episodeId))
        throw new Error('基础文件与成果台账归属冲突');
      for (const version of [base.active, base.archive]) {
        if (version && version !== original && !isDeepStrictEqual(idsFor(version.data, indexed, file), ids))
          throw new Error('基础文件与归档归属冲突');
      }
      const basename = ids.episodeId ? idEpisodeFilename(ids.index, ids.episodeId).replace(/\.mp4$/, '_metadata.json')
        : downloadIdName(ids.seriesId) + '_metadata.json';
      const normalized = path.join(path.dirname(file), basename);
      const activeCombined = combined(base.active?.data);
      if (combined(original.data)) stats.combined++;
      if (activeCombined && base.archive && !base.archive.bytes.equals(base.active.bytes))
        throw new Error('归档与历史原文件内容不一致');
      const indexedOriginal = baseRow?.relative_path === rel && (original === base.archive || original === base.active);
      const wanted = targets(original.data, ids, normalized, indexedOriginal ? baseRow.collected_at : null);
      for (const kind of PARTS) {
        const prior = previous.get(kind);
        const part = (prior?.active || prior?.archive)?.data;
        if (!ids.episodeId || !discussionData(kind, part?.[kind])) continue;
        verifyData(part, ids, kind);
        const entry = { kind, file: episodePartPath(normalized, kind), data: part, standalone: true };
        const index = wanted.findIndex(item => item.kind === kind);
        if (index < 0) wanted.push(entry);
        else if (prior.filename !== entry.file || lookup.get(...key, kind)) wanted[index] = entry;
      }

      const changes = [];
      const moves = new Set();
      for (const item of wanted) {
        const { kind } = item;
        const row = lookup.get(...key, kind);
        if (blocked(row)) continue;
        const prior = previous.get(kind);
        const oldRel = relative(prior.filename);
        const itemRel = relative(item.file);
        if (row && row.relative_path !== oldRel && row.relative_path !== itemRel)
          throw new Error('元数据文件与成果台账归属冲突');
        const renaming = oldRel !== itemRel;
        const rewrite = kind === 'metadata' && !renaming && activeCombined;
        if (row?.relative_path === oldRel && prior.active && (renaming || rewrite) && !matchesRow(row, oldRel, prior.active))
          throw new Error('旧文件身份发生变化，保留原件');
        if (row?.relative_path === oldRel && renaming && !prior.active &&
            (!prior.archive || !movedOriginalMatches(root, prior.archived, prior.archive, row)))
          throw new Error('无法根据归档确认旧文件身份');
        const existing = renaming ? snapshot(root, item.file) : prior.active;
        let data = item.data;
        let collectedAt = item.standalone
          ? dateOf(row?.collected_at, data[kind]?.fetched_at, data.fetched_at) : item.collectedAt;
        if (existing && !rewrite) {
          verifyData(existing.data, ids, kind);
          const indexed = matchesRow(row, itemRel, existing);
          const samePart = kind !== 'metadata' && isDeepStrictEqual(existing.data[kind], data?.[kind]);
          if (row?.relative_path === itemRel && !indexed && original === base.active && !activeCombined)
            throw new Error('已登记文件身份发生变化，保留原件');
          const sameOriginal = kind === 'metadata' && existing === original;
          if (!indexed && !isDeepStrictEqual(existing.data, data) && !samePart && !sameOriginal)
            throw new Error('已有不同内容或身份的目标文件，保留原件');
          data = existing.data;
          collectedAt = dateOf(row?.collected_at, data[kind]?.fetched_at,
            kind === 'metadata' ? data.public?.fetched_at : null, samePart ? collectedAt : data.fetched_at, collectedAt);
        }
        verifyData(data, ids, kind);
        if (renaming && prior.active) moves.add(prior);
        const status = artifactStatus(data, ids, kind);
        if (existing && !rewrite && matchesRow(row, itemRel, existing) &&
            row.status === status && (row.collected_at ?? null) === (collectedAt ?? null)) continue;
        changes.push({ ...item, existing, data, collectedAt, status, write: !existing || rewrite });
      }
      const discussionOnly = !wanted.some(item => item.kind === 'metadata');
      if (activeCombined && discussionOnly && !blocked(baseRow)) {
        if (baseRow && !matchesRow(baseRow, rel, base.active)) throw new Error('旧基础文件身份发生变化，保留原件');
        moves.add(base);
      }
      const recoverRetirement = baseRow?.relative_path === rel && !blocked(baseRow) && discussionOnly && !base.active && base.archive;
      if (recoverRetirement && !movedOriginalMatches(root, base.archived, base.archive, baseRow))
        throw new Error('无法根据归档确认旧基础成果的文件身份');
      const retireBase = baseRow && discussionOnly && (moves.has(base) || recoverRetirement);
      if (!changes.length && !moves.size && !retireBase) { stats.skipped++; continue; }
      const backups = new Set(moves);
      if (activeCombined && changes.length) backups.add(base);
      for (const prior of backups) {
        if (prior.archive && !prior.archive.bytes.equals(prior.active.bytes))
          throw new Error('归档与历史原文件内容不一致');
      }
      if (!dryRun) {
        db.exec('BEGIN IMMEDIATE');
        transaction = true;
        for (const prior of backups) {
          if (!prior.archive) publish(root, prior.archived, prior.active.bytes, null);
        }
        for (const change of changes) {
          const result = change.write
            ? publish(root, change.file, Buffer.from(JSON.stringify(change.data, null, 2) + '\n'), change.existing)
            : snapshot(root, change.file);
          if (!result || !isDeepStrictEqual(result.data, change.data)) throw new Error('目标文件验证失败');
          verifyData(result.data, ids, change.kind);
          const info = artifactRecord(root, change.file, { ...ids, kind: change.kind });
          if (!sameArtifactFingerprint(result.stat, info)) throw new Error('验证后目标文件发生变化');
          put.run(...key, change.kind, ids.index, info.relativePath, info.size,
            JSON.stringify(info.identity), change.status, change.collectedAt ?? null);
          const saved = lookup.get(...key, change.kind);
          if (!matchesRow(saved, info.relativePath, result) || saved.status !== change.status ||
              saved.collected_at !== (change.collectedAt ?? null)) throw new Error('成果台账验证失败');
        }
        for (const prior of moves) {
          if (!sameSnapshot(snapshot(root, prior.filename)?.stat, prior.active.stat)) throw new Error('原始文件发生变化');
          const retained = path.join(path.dirname(prior.archived), '.original-' + randomUUID());
          fs.renameSync(prior.filename, retained);
          syncDirectory(prior.filename);
          syncDirectory(retained);
        }
        if (retireBase) retire.run(...key);
        db.exec('COMMIT');
        transaction = false;
      }
      for (const change of changes)
        stats[change.kind === 'metadata' ? (ids.episodeId ? 'episodeMetadata' : 'seriesMetadata') : change.kind]++;
      stats.artifacts += changes.length + Number(!!retireBase);
    } catch (error) {
      if (transaction) db.exec('ROLLBACK');
      stats.failed++;
      console.error(JSON.stringify({ path: rel, error: error.message }));
    }
  }

}

function main() {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, 'output-dir': { type: 'string' },
    'dry-run': { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('node scripts/migrations/split-legacy-metadata.js --data-dir DIR --output-dir DIR [--dry-run]');
    return;
  }
  const dataDir = values['data-dir'] || process.env.HG_DOWNLOAD_SERVICE_DATA;
  const outputDir = values['output-dir'] || process.env.HG_DOWNLOAD_SERVICE_OUTPUT;
  if (!dataDir || !outputDir) throw new Error('请指定 --data-dir 和 --output-dir，或设置对应的 Worker 环境变量');
  const root = fs.realpathSync(outputDir);
  const stateDir = fs.realpathSync(dataDir);
  const stateFile = path.join(stateDir, 'download-state.sqlite');
  if (!fs.lstatSync(stateFile).isFile()) throw new Error('下载状态数据库不是普通文件');
  const dryRun = !!values['dry-run'];
  const { app } = createNodeDownloadPlatform();
  app.setPath('userData', stateDir);
  if (!dryRun && !app.requestSingleInstanceLock()) throw new Error('请先停止使用此资料目录的 Worker 或其他脚本');
  const stats = { dryRun, combined: 0, seriesMetadata: 0, episodeMetadata: 0, comments: 0, danmaku: 0,
    artifacts: 0, skipped: 0, failed: 0 };
  let db;
  try {
    db = new DatabaseSync(stateFile, { readOnly: dryRun });
    db.exec('PRAGMA busy_timeout=3000');
    migrate(db, root, dryRun, stats);
  } finally {
    db?.close();
    app.releaseSingleInstanceLock();
  }
  console.log(JSON.stringify(stats, null, 2));
  if (stats.failed) process.exitCode = 1;
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
