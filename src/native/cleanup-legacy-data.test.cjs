// SPDX-License-Identifier: GPL-3.0-only
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { openDownloadState } = require('./download-state');

const project = path.resolve(__dirname, '../..');
const scriptPath = 'scripts/migrations/cleanup-legacy-data.js';
const legacy = ['batch_tasks', 'output_metadata_work', 'download_batch_check_items'];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-legacy-cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const database = path.join(root, 'download-state.sqlite');
  openDownloadState(database).close();
  function execute(action) {
    const db = new DatabaseSync(database);
    try { return action(db); } finally { db.close(); }
  }
  execute(db => db.exec(`
    CREATE TABLE batch_tasks (batch_id TEXT, task_type TEXT);
    CREATE TABLE output_metadata_work (batch TEXT, series TEXT, episode TEXT, part TEXT, status TEXT, attempts INTEGER, retry_at INTEGER, error TEXT);
    CREATE TABLE download_batch_check_items (batch TEXT, series TEXT, episodes TEXT);
    INSERT INTO batch_tasks VALUES ('old','media');
    INSERT INTO output_metadata_work VALUES ('old','123456','123457','base','completed',0,0,NULL);
    INSERT INTO download_batch_check_items VALUES ('old','123456','[]');
    INSERT INTO download_batch_catalog VALUES ('current','123456','[]');
    INSERT INTO download_batch_tasks VALUES ('current','current-video');
    INSERT INTO artifacts VALUES ('hongguo','123456','123457','media',1,'1_123457.mp4',10,'{}','ready',NULL),
      ('hongguo','123456','123457','comments',1,'1_123457_comments.json',10,'{}','partial',NULL);
  `));
  const output = path.join(root, 'downloads');
  const backups = path.join(output, '.metadata-migration-backup');
  const archive = path.join(backups, '123456', 'old.metadata.json');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  const content = JSON.stringify({ kind: 'episode', series_id: '123456', episode_id: '123457', comments: {} });
  fs.writeFileSync(archive, content);
  fs.writeFileSync(path.join(output, '1_123457.mp4'), 'real video');
  fs.writeFileSync(path.join(output, '1_123457_comments.json'), content);
  const run = (args = [], { script = path.join(project, scriptPath), preload } = {}) => {
    const launch = preload ? ['--require', preload] : [];
    const result = spawnSync(process.execPath, [...launch, script, '--data-dir', root, '--output-dir', output, ...args], { encoding: 'utf8' });
    if (result.error) throw result.error;
    return { ...result, report: result.stdout ? JSON.parse(result.stdout) : null };
  };
  const tables = () => execute(db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const current = () => execute(db => ['artifacts', 'download_batch_catalog', 'download_batch_tasks', 'collection_work_items', 'series_tasks']
    .map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()));
  return { root, output, backups, archive, content, execute, run, tables, current };
}

test('cleanup previews counts, drops only specified tables, and requires a separate backup flag', t => {
  const f = fixture(t);
  const current = f.current();
  const preview = f.run(['--remove-backups']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.report.dryRun, true);
  assert.deepEqual(preview.report.tables.map(({ name, records }) => [name, records]), legacy.map(name => [name, 1]));
  assert.deepEqual(preview.report.backups, { requested: true, files: 1, bytes: Buffer.byteLength(f.content) });
  assert.ok(legacy.every(name => f.tables().includes(name)));
  assert.ok(fs.existsSync(f.archive));
  assert.equal(f.run(['--apply']).status, 0);
  assert.ok(legacy.every(name => !f.tables().includes(name)));
  assert.ok(fs.existsSync(f.archive));
  openDownloadState(path.join(f.root, 'download-state.sqlite')).close();
  assert.ok(legacy.every(name => !f.tables().includes(name)));
  assert.equal(f.run(['--apply', '--remove-backups']).status, 0);
  assert.equal(f.run(['--apply', '--remove-backups']).report.backups.files, 0);
  assert.deepEqual(f.current(), current);
  assert.deepEqual(fs.readdirSync(f.output), ['1_123457.mp4', '1_123457_comments.json']);
});

test('cleanup refuses an unfinished schema upgrade and any surviving SQLite dependency', t => {
  const f = fixture(t);
  f.execute(db => db.exec('DELETE FROM initialized WHERE id=5;'));
  const beforeUpgrade = f.run(['--apply']);
  assert.equal(beforeUpgrade.status, 1);
  assert.deepEqual(beforeUpgrade.report.dependencies.map(row => row.table), ['output_metadata_work']);
  openDownloadState(path.join(f.root, 'download-state.sqlite')).close();
  f.execute(db => db.exec('CREATE VIEW current_dependency AS SELECT * FROM batch_tasks;'));
  const view = f.run(['--apply', '--remove-backups']);
  assert.equal(view.status, 1);
  assert.ok(view.report.dependencies.some(row => row.source === 'view current_dependency'));
  assert.ok(legacy.every(name => f.tables().includes(name)));
  assert.ok(fs.existsSync(f.archive));
});

test('cleanup checks source dependencies before dropping legacy tables', t => {
  const f = fixture(t);
  const copy = path.join(f.root, 'checkout');
  for (const file of [scriptPath, 'src/native/node-download-platform.js', 'src/native/download-state-upgrade.js']) {
    fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    fs.copyFileSync(path.join(project, file), path.join(copy, file));
  }
  fs.writeFileSync(path.join(copy, 'src/native/consumer.js'), "const query = 'SELECT * FROM output_metadata_work';");
  const blocked = f.run(['--apply'], { script: path.join(copy, scriptPath) });
  assert.equal(blocked.status, 1);
  assert.deepEqual(blocked.report.dependencies, [{ table: 'output_metadata_work', source: 'src/native/consumer.js' }]);
  assert.ok(legacy.every(name => f.tables().includes(name)));
});

test('cleanup waits for confirmed selections to be carried forward from an old database', t => {
  const f = fixture(t);
  f.execute(db => db.exec(`ALTER TABLE download_batch_items DROP COLUMN confirmed;
    INSERT INTO download_batches VALUES ('old','{"id":"old","preview":{"id":"approval","status":"applied"}}');
    INSERT INTO download_batch_items (batch,series,sequence,item) VALUES ('old','123456',0,'{"seriesId":"123456"}');
    UPDATE download_batch_check_items SET episodes='[["123457",["comments"]]]' WHERE batch='old';`));
  const blocked = f.run(['--apply']);
  assert.equal(blocked.status, 1);
  assert.deepEqual(blocked.report.dependencies.map(row => row.table), ['download_batch_check_items']);
  openDownloadState(path.join(f.root, 'download-state.sqlite')).close();
  assert.equal(f.run(['--apply']).status, 0);
  const selected = f.execute(db => db.prepare("SELECT confirmed FROM download_batch_items WHERE batch='old'").get());
  assert.deepEqual(JSON.parse(selected.confirmed), { id: 'approval', episodes: [['123457', ['comments']]] });
});

test('cleanup rejects a video in the backup directory before applying any changes', t => {
  const f = fixture(t);
  const video = path.join(f.backups, 'unexpected.mp4');
  fs.writeFileSync(video, 'video bytes');
  const blocked = f.run(['--apply', '--remove-backups']);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /非迁移文件/);
  assert.ok(legacy.every(name => f.tables().includes(name)));
  assert.equal(fs.readFileSync(video, 'utf8'), 'video bytes');
  assert.ok(fs.existsSync(f.archive));
});

test('interrupted cleanup rolls back table drops and can resume backup removal after commit', t => {
  const f = fixture(t);
  const preload = path.join(f.root, 'interrupt.cjs');
  fs.writeFileSync(preload, `const prototype = require('node:sqlite').DatabaseSync.prototype;
    const exec = prototype.exec;
    prototype.exec = function(sql) { if (sql.startsWith('DROP TABLE "output_metadata_work"')) process.exit(77); return exec.call(this, sql); };`);
  assert.equal(f.run(['--apply', '--remove-backups'], { preload }).status, 77);
  assert.ok(legacy.every(name => f.tables().includes(name)));
  assert.ok(fs.existsSync(f.archive));
  fs.writeFileSync(preload, `const fs = require('node:fs'); const unlink = fs.unlinkSync;
    fs.unlinkSync = file => { if (String(file).includes('.metadata-migration-backup')) process.exit(78); return unlink(file); };`);
  assert.equal(f.run(['--apply', '--remove-backups'], { preload }).status, 78);
  assert.ok(legacy.every(name => !f.tables().includes(name)));
  assert.ok(fs.existsSync(f.archive));
  assert.equal(f.run(['--apply', '--remove-backups']).status, 0);
  assert.equal(fs.existsSync(f.backups), false);
});
