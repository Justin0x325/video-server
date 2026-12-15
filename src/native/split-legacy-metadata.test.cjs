// SPDX-License-Identifier: GPL-3.0-only
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { artifactRecord, sameArtifactFingerprint } = require('./artifact-files');
const { openDownloadState } = require('./download-state');
const { readFileIdentity } = require('./file-identity');

const series = '7609630308928867352';
const episode = '7609630308928867353';
const source = 'hongguo';
const timestamp = '2026-12-15T12:12:00.000Z';
const original = {
  kind: 'episode', schema_version: 2, series_id: series, episode_id: episode, source, index: 1,
  public: { status: 'available', like_count: 9 }, fetched_at: '2026-12-15T14:00:00+02:00',
  comments: { status: 'available', source: 'official', stop_reason: 'source_end', items: [], fetched_at: timestamp },
  danmaku: { status: 'partial', truncated: true, stop_reason: 'page_limit', items: [{ time: 2, text: 'actual item' }] },
};
const expectedBase = '2026-12-15T12:00:00.000Z';
const script = path.resolve(__dirname, '../../scripts/migrations/split-legacy-metadata.js');

function setup(t, doc = original, logged = true, oldNames = false) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-metadata-migration-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, 'output');
  const dataDir = path.join(scratch, 'state');
  const name = oldNames ? 'E1.metadata.json' : `1_${episode}_metadata.json`;
  const sub = path.join(root, series);
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(dataDir);
  const database = path.join(dataDir, 'download-state.sqlite');
  const file = path.join(sub, name);
  const raw = Buffer.from(JSON.stringify(doc));
  fs.writeFileSync(file, raw);
  const db = new DatabaseSync(database);
  db.exec(`CREATE TABLE artifacts (source TEXT NOT NULL, series_id TEXT NOT NULL, episode_id TEXT NOT NULL,
    kind TEXT NOT NULL, episode_index INTEGER, relative_path TEXT NOT NULL, size INTEGER NOT NULL,
    identity TEXT NOT NULL, status TEXT NOT NULL, representation TEXT NOT NULL DEFAULT 'legacy',
    PRIMARY KEY(source,series_id,episode_id,kind));`);
  if (logged) {
    const record = artifactRecord(root, file, { kind: 'metadata', seriesId: series, episodeId: episode, index: 1 });
    db.prepare("INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,'ready','legacy')")
      .run(source, series, episode, 'metadata', 1, record.relativePath, record.size, JSON.stringify(record.identity));
  }
  db.close();
  const archive = path.join(root, '.metadata-migration-backup', series, name);
  const run = (...options) => {
    const result = spawnSync(process.execPath, [script, '--data-dir', dataDir, '--output-dir', root, ...options], { encoding: 'utf8' });
    if (result.error) throw result.error;
    return { code: result.status, stderr: result.stderr, stats: result.stdout && JSON.parse(result.stdout) };
  };
  const query = sql => {
    const db = new DatabaseSync(database);
    try { return db.prepare(sql).all(); } finally { db.close(); }
  };
  return { dataDir, database, root, sub, file, name, raw, archive, run, query };
}

test('preview is read-only, migration preserves data and timestamps, and rerun keeps file identities', t => {
  const m = setup(t);
  const seriesFile = path.join(m.sub, `${series}_metadata.json`);
  fs.writeFileSync(seriesFile, JSON.stringify({ kind: 'series', source, series_id: series,
    public: { status: 'available' }, episodes: [{ index: 1, episode_id: episode }] }));
  const oldDb = fs.readFileSync(m.database);
  const dry = m.run('--dry-run');
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.stats, { dryRun: true, combined: 1, media: 0, seriesMetadata: 1, episodeMetadata: 1, comments: 1,
    danmaku: 1, artifacts: 4, skipped: 0, failed: 0 });
  assert.deepEqual(fs.readFileSync(m.database), oldDb);
  assert.deepEqual(fs.readFileSync(m.file), m.raw);
  assert.equal(fs.existsSync(m.archive), false);
  assert.equal(fs.existsSync(path.join(m.dataDir, 'service-lock.sqlite')), false);

  const apply = m.run();
  assert.equal(apply.code, 0, apply.stderr);
  assert.equal(apply.stats.artifacts, 4);
  assert.deepEqual(fs.readFileSync(m.archive), m.raw);
  const base = JSON.parse(fs.readFileSync(m.file));
  assert.deepEqual(base.public, original.public);
  assert.ok(!('comments' in base) && !('danmaku' in base));

  const rows = m.query('SELECT * FROM artifacts ORDER BY episode_id,kind');
  assert.deepEqual(rows.map(row => [row.episode_id, row.kind, row.status, row.collected_at]), [
    ['', 'metadata', 'ready', null],
    [episode, 'comments', 'ready', timestamp],
    [episode, 'danmaku', 'partial', expectedBase],
    [episode, 'metadata', 'ready', expectedBase],
  ]);
  for (const row of rows) {
    const info = artifactRecord(m.root, path.join(m.root, row.relative_path), {
      seriesId: series, episodeId: row.episode_id, index: row.episode_index, kind: row.kind,
    });
    assert.ok(sameArtifactFingerprint({ size: row.size, identity: JSON.parse(row.identity) }, info));
  }
  const available = openDownloadState(m.database);
  t.after(() => available.close());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(m.root, rows[2].relative_path))).danmaku, original.danmaku);
  assert.equal(available.checkedArtifact(m.root, source, series, episode, 'danmaku', 1), null);
  assert.ok(available.checkedArtifact(m.root, source, series, episode, 'comments', 1));
  const job = { id: 'metadata-after-upgrade', root: m.root, phase: 'settled', origin: { type: 'outputs', outputs: ['metadata'] } };
  available.createBatch(job, []);
  available.planOutputs(job.id, series, { metadataTotal: 1 }, [
    { source, episodeId: '' },
    { source, episodeId: episode, episode: { vid_index: 1 } },
  ]);
  assert.equal(available.nextMetadataPart('base'), undefined);
  assert.equal(available.nextMetadataPart('comments'), undefined);
  assert.equal(available.nextMetadataPart('danmaku').episode, episode);

  const again = m.run();
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stats.artifacts, 0);
  assert.deepEqual(m.query('SELECT * FROM artifacts ORDER BY episode_id,kind'), rows);
});

test('rerun after a failed SQLite transaction reconciles files published before rollback', t => {
  const m = setup(t);
  const db = new DatabaseSync(m.database);
  db.exec(`CREATE TRIGGER fail_metadata_migration BEFORE INSERT ON artifacts WHEN NEW.kind='comments'
    BEGIN SELECT RAISE(ABORT, 'fixture refuses comments'); END;`);
  const first = m.run();
  assert.equal(first.code, 1);
  assert.match(first.stderr, /fixture refuses comments/);
  assert.equal(m.query('SELECT count(*) AS n FROM artifacts')[0].n, 1);
  assert.deepEqual(fs.readFileSync(m.archive), m.raw);
  assert.equal(JSON.parse(fs.readFileSync(m.file)).comments, undefined);
  db.exec('DROP TRIGGER fail_metadata_migration');
  db.close();
  const again = m.run();
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stats.artifacts, 3);
  assert.deepEqual(fs.readFileSync(m.archive), m.raw);
});

test('unregistered historical name is supported and missing sections do not manufacture outputs', t => {
  const m = setup(t, { ...original, fetched_at: undefined, comments: { status: 'pending', items: [] }, danmaku: null }, false, true);
  const result = m.run();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(m.query('SELECT kind, relative_path, collected_at FROM artifacts').map(row => [...Object.values(row)]),
    [['metadata', `${series}/E1.metadata.json`, null]]);
  assert.deepEqual(fs.readdirSync(m.sub), ['E1.metadata.json']);
  assert.deepEqual(fs.readFileSync(m.archive), m.raw);
});

test('conflicting or replaced files leave the original and the affected artifact row intact', t => {
  const m = setup(t);
  const commentsFile = m.file.replace('_metadata.json', '_comments.json');
  const conflict = { kind: 'comments', source, series_id: '12345678', episode_id: episode, index: 1, comments: original.comments };
  fs.writeFileSync(commentsFile, JSON.stringify(conflict));
  const preview = m.run('--dry-run');
  assert.equal(preview.code, 1);
  assert.match(preview.stderr, /分集元数据文件归属不匹配/);
  const apply = m.run();
  assert.equal(apply.code, 1);
  assert.equal(apply.stats.failed, 1);
  assert.equal(fs.existsSync(m.archive), false);
  assert.deepEqual(fs.readFileSync(m.file), m.raw);
  assert.deepEqual(JSON.parse(fs.readFileSync(commentsFile)), conflict);
  assert.equal(m.query('SELECT count(*) AS n FROM artifacts')[0].n, 1);
});

test('an earlier .combined.json backup cannot turn a split wrapper timestamp into an unknown capture time', t => {
  const { fetched_at, comments, ...base } = original;
  const prior = { ...base, comments: { ...comments, fetched_at: undefined } };
  const m = setup(t, prior, false);
  const { comments: saved, danmaku, ...plain } = prior;
  fs.renameSync(m.file, m.file.replace('.json', '.combined.json'));
  fs.writeFileSync(m.file, JSON.stringify(plain));
  const commentsPath = m.file.replace('_metadata.json', '_comments.json');
  fs.writeFileSync(commentsPath, JSON.stringify({ kind: 'comments', schema_version: 2, source,
    series_id: series, episode_id: episode, index: 1, comments: saved, fetched_at: timestamp }));
  const result = m.run();
  assert.equal(result.code, 0, result.stderr);
  const row = m.query("SELECT * FROM artifacts WHERE kind='comments'")[0];
  assert.equal(row.collected_at, null);
  assert.equal(JSON.parse(fs.readFileSync(commentsPath)).fetched_at, timestamp);
});

for (const kind of ['comments', 'danmaku']) {
  test(`retry retires stale metadata after a deferred COMMIT failure with only ${kind}`, t => {
    const { public: _public, comments, danmaku, ...ids } = original;
    const m = setup(t, { ...ids, [kind]: { comments, danmaku }[kind] });
    const db = new DatabaseSync(m.database);
    db.exec(`CREATE TABLE migration_test_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE migration_test_child (id INTEGER REFERENCES migration_test_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_commit AFTER UPDATE OF status ON artifacts
      WHEN NEW.kind='metadata' AND NEW.status='deleted' BEGIN
        INSERT INTO migration_test_child VALUES (1);
      END;`);
    const initial = m.query("SELECT identity FROM artifacts WHERE kind='metadata'")[0].identity;
    const first = m.run();
    assert.equal(first.code, 1);
    assert.match(first.stderr, /FOREIGN KEY constraint failed/);
    assert.equal(fs.existsSync(m.file), false);
    assert.deepEqual(fs.readFileSync(m.archive), m.raw);
    const copies = fs.readdirSync(path.dirname(m.archive)).filter(name => name.startsWith('.original-'));
    assert.equal(copies.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(m.archive), copies[0])), m.raw);
    assert.equal(m.query("SELECT status FROM artifacts WHERE kind='metadata'")[0].status, 'ready');
    const split = m.file.replace('_metadata.json', `_${kind}.json`);
    const identity = fs.statSync(split, { bigint: true }).ino;

    db.exec('DROP TRIGGER fail_commit');
    db.close();
    assert.equal(m.run('--dry-run').stats.artifacts, 2);
    assert.equal(m.query("SELECT status FROM artifacts WHERE kind='metadata'")[0].status, 'ready');
    const recovered = m.run();
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.equal(recovered.stats.artifacts, 2);
    const rows = m.query('SELECT kind,status,identity FROM artifacts ORDER BY kind');
    assert.equal(rows.find(row => row.kind === 'metadata').status, 'deleted');
    assert.equal(rows.find(row => row.kind === 'metadata').identity, initial);
    assert.equal(rows.find(row => row.kind === kind).status, kind === 'comments' ? 'ready' : 'partial');
    assert.equal(fs.statSync(split, { bigint: true }).ino, identity);
    assert.equal(fs.existsSync(m.file), false);
    assert.equal(m.run().stats.artifacts, 0);
    assert.deepEqual(fs.readFileSync(m.archive), m.raw);
  });
}

test('migration registers verified historical media absent from artifacts, even after the old import marker', t => {
  const m = setup(t);
  const db = new DatabaseSync(m.database);
  db.exec(`CREATE TABLE initialized (id INTEGER PRIMARY KEY);
    INSERT INTO initialized VALUES (3);
    CREATE TABLE download_tasks(id TEXT PRIMARY KEY,payload TEXT NOT NULL);`);
  const file = path.join(m.sub, `1_${episode}.mp4`);
  fs.writeFileSync(file, Buffer.alloc(103 * 1024, 33));
  const task = {
    savePath: file, status: 'completed', fileIdentity: readFileIdentity(file),
    hongguoInfo: { series_id: series, vid: episode, vid_index: 1 },
  };
  const write = db.prepare('INSERT INTO download_tasks VALUES (?,?)');
  write.run('video', JSON.stringify(task));
  write.run('video-duplicate', JSON.stringify(task));

  const replaced = path.join(m.sub, 'replaced.mp4');
  fs.writeFileSync(replaced, Buffer.alloc(103 * 1024, 44));
  const previous = readFileIdentity(replaced);
  fs.writeFileSync(replaced + '.new', Buffer.alloc(103 * 1024, 44));
  fs.renameSync(replaced + '.new', replaced);
  write.run('replaced', JSON.stringify({ ...task, savePath: replaced, fileIdentity: previous,
    hongguoInfo: { ...task.hongguoInfo, vid: '7609630308928867354', vid_index: 2 } }));
  db.close();

  const preview = m.run('--dry-run');
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(preview.stats.media, 1);
  assert.equal(m.query("SELECT * FROM artifacts WHERE kind='media'").length, 0);
  const apply = m.run();
  assert.equal(apply.code, 0, apply.stderr);
  assert.equal(apply.stats.media, 1);
  const [row] = m.query("SELECT * FROM artifacts WHERE kind='media'");
  assert.equal(row.episode_id, episode);
  assert.equal(row.relative_path, path.relative(m.root, file));
  assert.equal(row.status, 'ready');
  assert.equal(row.collected_at, null);
  assert.equal(m.run().stats.media, 0);
  assert.equal(m.query("SELECT * FROM artifacts WHERE kind='media'").length, 1);
});
