// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseArgs } = require('node:util');
const { createNodeDownloadPlatform } = require('../../src/native/node-download-platform');
const { legacyTableDependencies } = require('../../src/native/download-state-upgrade');

const TABLES = ['batch_tasks', 'output_metadata_work', 'download_batch_check_items'];
const BACKUP = '.metadata-migration-backup';
const ROOT = path.resolve(__dirname, '../..');
const TABLE_REFERENCE = new RegExp(`\\b(${TABLES.join('|')})\\b`, 'gi');
const SOURCE_FILE = /\.(?:[cm]?js|jsx|tsx?|py|sql|sh)$/;
const TEST_FILE = /(?:\.test\.[cm]?js$|^test_.*\.py$)/;
const ARCHIVE_FILE = /(?:[_.](?:metadata|comments|danmaku)\.json$|^\.original-[a-f0-9-]{36}$)/;

function* sourceFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['node_modules', 'tests', '__pycache__'].includes(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && (directory !== ROOT || ['src', 'scripts', 'deploy'].includes(entry.name))) yield* sourceFiles(file);
    if (entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) yield file;
  }
}

function codeDependencies() {
  const dependencies = [];
  for (const file of sourceFiles(ROOT)) {
    if (file === __filename) continue;
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    for (const match of fs.readFileSync(file, 'utf8').matchAll(TABLE_REFERENCE)) {
      const table = match[1].toLowerCase();
      // This module uses only these two tables in gated, one-time schema upgrades.
      if (rel === 'src/native/download-state-upgrade.js' && table !== 'batch_tasks') continue;
      dependencies.push({ table, source: rel });
    }
  }
  return dependencies;
}

function databaseDependencies(db) {
  const dependencies = legacyTableDependencies(db).map(table => ({ table, source: '数据库尚未完成当前版本的结构升级' }));
  for (const row of db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND type!='index'").all()) {
    if (row.type === 'table' && TABLES.includes(row.name.toLowerCase())) continue;
    for (const match of row.sql.matchAll(TABLE_REFERENCE))
      dependencies.push({ table: match[1].toLowerCase(), source: `${row.type} ${row.name}` });
  }
  return dependencies;
}

function fingerprint(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function backupPlan(output, db) {
  const root = fs.realpathSync(output);
  const backup = path.join(root, BACKUP);
  const entries = [];
  const directories = [];
  const first = fs.lstatSync(backup, { throwIfNoEntry: false });
  if (!first) return { entries, directories };
  const schema = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifacts'").get();
  if (schema && db.prepare(`SELECT 1 FROM artifacts WHERE replace(relative_path, char(92), '/') = ?
    OR instr(replace(relative_path, char(92), '/'), ? || '/')=1 LIMIT 1`).get(BACKUP, BACKUP))
    throw new Error('成果台账仍引用备份目录，已保留该目录');

  function walk(directory) {
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory)
      throw new Error('备份目录含符号链接或不可确认');
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file, { bigint: true });
      if (stat.isDirectory()) { walk(file); continue; }
      if (!stat.isFile() || !ARCHIVE_FILE.test(name)) throw new Error(`备份包含非迁移文件，已保留：${path.relative(root, file)}`);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (fingerprint(stat) !== fingerprint(fs.fstatSync(fd, { bigint: true }))) throw new Error('备份文件已变化');
        const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!['series', 'episode', 'comments', 'danmaku'].includes(data?.kind) || typeof data.series_id !== 'string' ||
            fingerprint(stat) !== fingerprint(fs.fstatSync(fd, { bigint: true })))
          throw new Error(`无法确认元数据归档，已保留：${path.relative(root, file)}`);
      } finally { fs.closeSync(fd); }
      entries.push({ file, identity: fingerprint(stat), size: Number(stat.size) });
    }
    const stat = fs.lstatSync(directory, { bigint: true });
    directories.push({ directory, device: stat.dev, inode: stat.ino });
  }
  walk(backup);
  return { entries, directories };
}

function removeBackups({ entries, directories }) {
  for (const entry of entries) {
    if (fs.realpathSync(entry.file) !== entry.file || fingerprint(fs.lstatSync(entry.file, { bigint: true })) !== entry.identity)
      throw new Error('备份文件在预览后发生变化，停止清理');
    fs.unlinkSync(entry.file);
  }
  for (const { directory, device, inode } of directories) {
    const stat = fs.lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || fs.realpathSync(directory) !== directory || stat.dev !== device || stat.ino !== inode)
      throw new Error('备份目录在预览后发生变化，停止清理');
    fs.rmdirSync(directory);
  }
}

function main() {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, 'output-dir': { type: 'string' },
    apply: { type: 'boolean' }, 'remove-backups': { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('node scripts/migrations/cleanup-legacy-data.js --data-dir DIR [--apply] [--remove-backups --output-dir DIR]');
    return;
  }
  const dataDir = values['data-dir'] || process.env.HG_DOWNLOAD_SERVICE_DATA;
  const outputDir = values['output-dir'] || process.env.HG_DOWNLOAD_SERVICE_OUTPUT;
  if (!dataDir) throw new Error('请指定 --data-dir 或 HG_DOWNLOAD_SERVICE_DATA');
  if (values['remove-backups'] && !outputDir) throw new Error('清理备份必须指定 --output-dir 或 HG_DOWNLOAD_SERVICE_OUTPUT');
  const dir = fs.realpathSync(dataDir);
  const file = path.join(dir, 'download-state.sqlite');
  if (!fs.lstatSync(file).isFile()) throw new Error('下载状态数据库不是普通文件');
  const { app } = createNodeDownloadPlatform();
  app.setPath('userData', dir);
  if (values.apply && !app.requestSingleInstanceLock()) throw new Error('请先停止使用此资料目录的 Worker 或其他脚本');
  let db;
  let transaction = false;
  try {
    db = new DatabaseSync(file, { readOnly: !values.apply });
    db.exec('PRAGMA busy_timeout=3000');
    if (values.apply) { db.exec('BEGIN IMMEDIATE'); transaction = true; }
    const dependencies = [...codeDependencies(), ...databaseDependencies(db)];
    const tables = TABLES.map(name => {
      const exists = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND lower(name)=?").get(name);
      return { name, exists, records: exists ? db.prepare(`SELECT count(*) AS count FROM "${name}"`).get().count : 0 };
    });
    const backups = values['remove-backups'] ? backupPlan(outputDir, db) : { entries: [], directories: [] };
    console.log(JSON.stringify({ dryRun: !values.apply, tables, backups: { requested: !!values['remove-backups'],
      files: backups.entries.length, bytes: backups.entries.reduce((total, entry) => total + entry.size, 0) }, dependencies }, null, 2));
    if (dependencies.length) throw new Error('当前代码或数据库仍依赖旧表，已停止清理');
    if (!values.apply) return;
    for (const { name, exists } of tables) if (exists) db.exec(`DROP TABLE "${name}"`);
    db.exec('COMMIT');
    transaction = false;
    removeBackups(backups);
  } finally {
    if (transaction) db.exec('ROLLBACK');
    db?.close();
    app.releaseSingleInstanceLock();
  }
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
