// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { parseArgs, isDeepStrictEqual } = require('node:util');
const { createNodeDownloadPlatform } = require('../../src/native/node-download-platform');
const { selectionSource } = require('../../src/native/selection-model.mjs');
const { idEpisodeFilename, isIdNamedEpisode } = require('../../src/native/download-names');
const { artifactFingerprint, sameArtifactFingerprint, artifactRecord, relativeArtifactPath } = require('../../src/native/artifact-files');
const { episodePartPath, validateEpisodeSidecar, discussionComplete } = require('../../src/native/download-metadata');
const { fileIdentityStillSameObject, legacyFileMatches, validateDirectoryIdentity } = require('../../src/native/file-identity');
const { pathConflicts } = require('../../src/native/download-task-view');
const { nasDirectoryIdentityCurrent } = require('../../src/native/nas-export');

const BACKUP = '.metadata-migration-backup';
const PARTS = ['comments', 'danmaku'];
const BASE_FILE = /(?:[_.]metadata)\.json$/;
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
    else if ((entry.isFile() || entry.isSymbolicLink()) && (BASE_FILE.test(entry.name) || INLINE_BACKUP.test(entry.name))) yield file;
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

function readTasks(db, root, configuredRoot) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='download_tasks'").get()) return [];
  return db.prepare('SELECT payload FROM download_tasks').all().map(({ payload }) => {
    const task = JSON.parse(payload);
    if (!path.isAbsolute(task.savePath || '')) return task;
    const rel = path.relative(configuredRoot, task.savePath);
    const inside = rel && !path.isAbsolute(rel) && !rel.split(path.sep).includes('..');
    if (inside) task.savePath = path.join(root, rel);
    return task;
  });
}

function taskHints(tasks) {
  const hints = new Map();
  for (const task of tasks) {
    const info = task.hongguoInfo;
    if (!info?.series_id || !info.vid || !path.isAbsolute(task.savePath || '') || !/\.mp4$/i.test(task.savePath)) continue;
    const modern = isIdNamedEpisode(task.savePath, String(info.series_id), info.vid, info.vid_index);
    const file = task.savePath.replace(/\.mp4$/i, modern ? '_metadata.json' : '.metadata.json');
    hints.set(file, info);
  }
  return hints;
}

function verifiedMedia(root, task, ids) {
  const file = task.savePath;
  const artifact = artifactRecord(root, file, { ...ids, kind: 'media' });
  if (artifact.size <= 100 * 1024) throw new Error('视频文件不完整');
  const nas = task.nasDestination;
  if (nas) {
    for (const directory of [nas.root, nas.directory])
      validateDirectoryIdentity({ directory, device: nas.device }, path.join(directory, 'directory-check'));
    relativeArtifactPath(nas.directory, file);
    if (!nasDirectoryIdentityCurrent(nas)) throw new Error('NAS 下载目录已变化');
  } else if (task.directoryIdentity) {
    validateDirectoryIdentity(task.directoryIdentity, file);
  }
  if (!(task.fileIdentity ? fileIdentityStillSameObject(task.fileIdentity, file) : legacyFileMatches(task, file)))
    throw new Error('视频文件身份无法确认');
  if (!sameArtifactFingerprint(artifact, artifactRecord(root, file, { ...ids, kind: 'media' })))
    throw new Error('视频文件在核对期间发生变化');
  return artifact;
}

function importExistingMedia(tasks, root, lookup, put, dryRun, stats) {
  const completed = tasks.filter(task => task.status === 'completed');
  const conflicts = pathConflicts(completed);
  const planned = new Set();
  for (const task of completed) {
    const info = task.hongguoInfo;
    const seriesId = String(info?.series_id || '');
    const episodeId = String(info?.vid || '');
    const index = Number(info?.vid_index);
    const source = selectionSource(seriesId);
    if (!source || !episodeId || !Number.isSafeInteger(index) || index < 1 ||
        !path.isAbsolute(task.savePath || '') || !/\.mp4$/i.test(task.savePath)) continue;
    const key = [source, seriesId, episodeId, 'media'];
    const target = JSON.stringify(key);
    if (planned.has(target) || lookup.get(...key)) continue;
    let artifact;
    try {
      if (task.pathConflict || conflicts.get(task.savePath)?.has(task)) throw new Error('视频保存路径冲突');
      artifact = verifiedMedia(root, task, { seriesId, episodeId, index });
    } catch (_) {
      stats.skipped++;
      continue;
    }
    if (!dryRun) put.run(...key, index, artifact.relativePath, artifact.size,
      JSON.stringify(artifact.identity), 'ready', null);
    planned.add(target);
    stats.media++;
    stats.artifacts++;
  }
}

function idsFor(data, row, file, hint) {
  const seriesId = data?.series_id;
  const source = selectionSource(seriesId);
  if (!source || (data.source != null && data.source !== source)) throw new Error('元数据来源或节目 ID 无效');
  if (data.kind === 'series') {
    if (data.episode_id || (row && row.episode_id !== '')) throw new Error('节目元数据含分集标识');
    return { source, seriesId, episodeId: '', index: null };
  }
  const episodeId = data.episode_id;
  const valid = source === 'hongguo' ? /^\d{6,30}$/ : source === 'hema' ? /^hema:\d{1,30}:\d{1,30}$/ : /^xifan(?::[A-Za-z0-9_-]{1,200}){3}$/;
  if (data.kind !== 'episode' || typeof episodeId !== 'string' || !valid.test(episodeId) ||
      source !== 'hongguo' && episodeId.slice(0, episodeId.lastIndexOf(':')) !== seriesId)
    throw new Error('分集标识与节目不匹配');
  const number = Number(/^\d+(?=_)/.exec(path.basename(file))?.[0]);
  const index = Number(data.index ?? row?.episode_index ??
    (String(hint?.series_id) === seriesId && String(hint.vid) === episodeId ? hint.vid_index : undefined) ??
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
  if (kind !== 'metadata') return discussionComplete(kind, data[kind]) ? 'ready' : 'partial';
  if (!ids.episodeId) return (ids.source === 'hongguo' ? data.public?.status === 'available' : data.catalog_status === 'available')
    && Array.isArray(data.episodes) && data.episodes.length ? 'ready' : 'partial';
  return data.public?.status === 'available' || ids.source !== 'hongguo' && data.public?.status === 'unavailable'
    ? 'ready' : 'partial';
}

function targets(original, ids, file, recordedAt) {
  const { comments, danmaku, ...fields } = original;
  const fieldsWithIds = { schema_version: original.schema_version ?? 2, source: ids.source,
    series_id: ids.seriesId, ...(ids.episodeId && { episode_id: ids.episodeId, index: ids.index }) };
  const mergedAt = dateOf(original.fetched_at, recordedAt);
  const hasBase = !combined(original) || fields.public || fields.media || fields.title || fields.video;
  const result = hasBase ? [{ kind: 'metadata', file, data: { ...fields, ...fieldsWithIds },
    collectedAt: dateOf(fields.public?.fetched_at, mergedAt) }] : [];
  for (const [kind, data] of Object.entries({ comments, danmaku })) {
    if (!ids.episodeId || !discussionData(kind, data)) continue;
    const collectedAt = dateOf(data.fetched_at, mergedAt);
    result.push({ kind, file: episodePartPath(file, kind),
      data: { ...fieldsWithIds, kind, [kind]: data, fetched_at: collectedAt }, collectedAt });
  }
  return result;
}

function migrate(db, root, configuredRoot, dryRun, stats) {
  const columns = db.prepare('PRAGMA table_info(artifacts)').all();
  if (!columns.length) throw new Error('数据库中没有 artifacts 成果台账');
  const hasTime = columns.some(column => column.name === 'collected_at');
  if (!dryRun && !hasTime) db.exec('ALTER TABLE artifacts ADD COLUMN collected_at TEXT');
  const lookup = db.prepare('SELECT * FROM artifacts WHERE source=? AND series_id=? AND episode_id=? AND kind=?');
  const listed = new Map();
  for (const row of db.prepare("SELECT * FROM artifacts WHERE kind='metadata'").iterate()) {
    const rows = listed.get(row.relative_path) || [];
    rows.push(row);
    listed.set(row.relative_path, rows);
  }
  const relative = file => relativeArtifactPath(root, file);
  const archiveDir = path.join(root, BACKUP);
  const archiveStat = fs.lstatSync(archiveDir, { throwIfNoEntry: false });
  if (archiveStat && !archiveStat.isDirectory()) throw new Error('归档目录不可用或含符号链接');
  const candidates = new Set(listed.keys());
  for (const file of filenames(root)) candidates.add(relative(file).replace(INLINE_BACKUP, '$1.json'));
  if (archiveStat) for (const file of filenames(archiveDir)) candidates.add(path.relative(archiveDir, file));
  const tasks = readTasks(db, root, configuredRoot);
  const hints = taskHints(tasks);
  const put = !dryRun && db.prepare(`INSERT INTO artifacts
    (source,series_id,episode_id,kind,episode_index,relative_path,size,identity,status,collected_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,series_id,episode_id,kind) DO UPDATE SET
    episode_index=excluded.episode_index,relative_path=excluded.relative_path,size=excluded.size,
    identity=excluded.identity,status=excluded.status,collected_at=excluded.collected_at`);
  const retire = !dryRun && db.prepare(`UPDATE artifacts SET status='deleted' WHERE source=? AND series_id=? AND episode_id=? AND kind='metadata'`);

  importExistingMedia(tasks, root, lookup, put, dryRun, stats);

  for (const rel of candidates) {
    let transaction = false;
    try {
      const listedRows = listed.get(rel) || [];
      if (listedRows.length && listedRows.every(blocked)) { stats.skipped++; continue; }
      const file = path.join(root, rel);
      if (rel !== relative(file) || !BASE_FILE.test(file)) throw new Error('台账基础文件路径无效');
      const active = snapshot(root, file);
      const archiveFile = path.join(archiveDir, rel);
      const archive = snapshot(root, archiveFile);
      const inline = !archive && !combined(active?.data) && snapshot(root, file.replace(/\.json$/, '.combined.json'));
      if (archive && !combined(archive.data) || inline && !combined(inline.data))
        throw new Error('归档中的元数据不是历史合并文件');
      const original = combined(active?.data) ? active : archive || inline || active;
      if (!original) throw new Error('找不到基础文件及归档');
      if (combined(original.data)) stats.combined++;
      const ids = idsFor(original.data, listedRows[0], file, hints.get(file));
      const key = [ids.source, ids.seriesId, ids.episodeId];
      const baseRow = lookup.get(...key, 'metadata');
      if (blocked(baseRow)) { stats.skipped++; continue; }
      if (listedRows.some(row => row.source !== ids.source || row.series_id !== ids.seriesId || row.episode_id !== ids.episodeId) ||
          baseRow && baseRow.relative_path !== rel)
        throw new Error('基础文件与成果台账归属冲突');
      const activeCombined = combined(active?.data);
      if (activeCombined && baseRow && !matchesRow(baseRow, rel, active))
        throw new Error('合并文件身份发生变化，保留原件');
      if (activeCombined && archive && !archive.bytes.equals(active.bytes)) throw new Error('归档与历史原文件内容不一致');
      const indexedOriginal = original === active && matchesRow(baseRow, rel, active) ||
        original === archive && baseRow && (!active || !matchesRow(baseRow, rel, active));
      const recordedAt = indexedOriginal ? baseRow.collected_at : null;
      const wanted = targets(original.data, ids, file, recordedAt);
      for (const kind of PARTS) {
        const target = episodePartPath(file, kind);
        if (!ids.episodeId || wanted.some(item => item.kind === kind) || lookup.get(...key, kind)) continue;
        const existing = snapshot(root, target);
        if (discussionData(kind, existing?.data?.[kind])) wanted.push({ kind, file: target });
      }
      const changes = [];
      for (const item of wanted) {
        const { kind } = item;
        const row = lookup.get(...key, kind);
        if (blocked(row)) continue;
        if (row?.relative_path && row.relative_path !== relative(item.file)) {
          const registeredFile = path.join(root, row.relative_path);
          const registered = snapshot(root, registeredFile);
          if (!registered || !matchesRow(row, relative(registeredFile), registered))
            throw new Error(`台账中已有不同位置的目标 ${row.relative_path}`);
          item.file = registeredFile;
        }
        const itemRel = relative(item.file);
        const existing = item.file === file ? active : snapshot(root, item.file);
        const rewrite = kind === 'metadata' && activeCombined;
        let data = item.data, collectedAt = item.collectedAt;
        if (existing && !rewrite) {
          verifyData(existing.data, ids, kind);
          const indexed = matchesRow(row, itemRel, existing);
          if (!indexed && original === active && !activeCombined && row)
            throw new Error(`已登记文件身份发生变化，保留 ${itemRel}`);
          const samePart = kind !== 'metadata' && isDeepStrictEqual(existing.data[kind], data?.[kind]);
          if (!indexed && data && !isDeepStrictEqual(existing.data, data) && !samePart &&
              (kind !== 'metadata' || !isDeepStrictEqual(existing.data, original.data)))
            throw new Error(`已有不同内容的文件，保留 ${itemRel}`);
            if (row && !indexed && !samePart && !isDeepStrictEqual(existing.data, data))
            throw new Error(`已登记文件身份发生变化，保留 ${itemRel}`);
          data = existing.data;
          collectedAt = dateOf(row?.collected_at, data[kind]?.fetched_at,
            kind === 'metadata' ? data.public?.fetched_at : null, samePart ? collectedAt : data.fetched_at, collectedAt);
        }
        if (!data) continue;
        verifyData(data, ids, kind);
        const status = artifactStatus(data, ids, kind);
        if (existing && !rewrite && matchesRow(row, itemRel, existing) &&
            row.status === status && (row.collected_at ?? null) === (collectedAt ?? null)) continue;
        changes.push({ ...item, existing, data, collectedAt, status, write: !existing || rewrite });
      }
      const discussionOnly = !wanted.some(item => item.kind === 'metadata');
      const moveOriginal = activeCombined && discussionOnly;
      const recoverRetirement = baseRow && discussionOnly && !active && original === archive;
      if (recoverRetirement && !movedOriginalMatches(root, archiveFile, archive, baseRow))
        throw new Error('无法根据归档确认旧基础成果的文件身份');
      const retireBase = baseRow && (moveOriginal || recoverRetirement);
      if (!changes.length && !moveOriginal && !retireBase) { stats.skipped++; continue; }
      if (!dryRun) {
        db.exec('BEGIN IMMEDIATE');
        transaction = true;
        if (activeCombined && !archive) publish(root, archiveFile, active.bytes, null);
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
        if (moveOriginal) {
          if (!sameSnapshot(snapshot(root, file)?.stat, active.stat)) throw new Error('原始文件发生变化');
          const retained = path.join(path.dirname(archiveFile), '.original-' + randomUUID());
          fs.renameSync(file, retained);
          syncDirectory(file);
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
  const stats = { dryRun, combined: 0, media: 0, seriesMetadata: 0, episodeMetadata: 0, comments: 0, danmaku: 0,
    artifacts: 0, skipped: 0, failed: 0 };
  let db;
  try {
    db = new DatabaseSync(stateFile, { readOnly: dryRun });
    db.exec('PRAGMA busy_timeout=3000');
    migrate(db, root, path.resolve(outputDir), dryRun, stats);
  } finally {
    db?.close();
    app.releaseSingleInstanceLock();
  }
  console.log(JSON.stringify(stats, null, 2));
  if (stats.failed) process.exitCode = 1;
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
