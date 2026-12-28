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
  let available;
  t.after(() => available?.close());
  const m = setup(t);
  const seriesFile = path.join(m.sub, `${series}_metadata.json`);
  const reviews = { status: 'partial', items: [{ content: 'programme review' }] };
  fs.writeFileSync(seriesFile, JSON.stringify({ kind: 'series', source, series_id: series,
    public: { status: 'available', reviews }, comments: reviews, episodes: [{ index: 1, episode_id: episode }] }));
  const oldDb = fs.readFileSync(m.database);
  const dry = m.run('--dry-run');
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.stats, { dryRun: true, combined: 1, seriesMetadata: 1, episodeMetadata: 1, comments: 1,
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
  const programme = JSON.parse(fs.readFileSync(seriesFile));
  assert.deepEqual(programme.comments, reviews);
  assert.deepEqual(programme.public.reviews, reviews);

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
  available = openDownloadState(m.database);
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
    [['metadata', path.join(series, `1_${episode}_metadata.json`), null]]);
  assert.deepEqual(fs.readdirSync(m.sub), [`1_${episode}_metadata.json`]);
  assert.deepEqual(fs.readFileSync(m.archive), m.raw);
  assert.equal(m.run().stats.artifacts, 0);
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

test('migration never reads task payloads or opens video files and preserves media rows', t => {
  const m = setup(t);
  const db = new DatabaseSync(m.database);
  db.exec("CREATE TABLE download_tasks(id TEXT PRIMARY KEY,payload TEXT NOT NULL); INSERT INTO download_tasks VALUES ('legacy', 'not JSON');");
  db.exec('ALTER TABLE artifacts ADD COLUMN collected_at TEXT');
  const video = path.join(m.sub, 'existing.mp4');
  const unregistered = path.join(m.sub, 'unregistered.mp4');
  fs.writeFileSync(video, Buffer.alloc(110 * 1024, 33));
  fs.writeFileSync(unregistered, Buffer.alloc(110 * 1024, 22));
  const record = artifactRecord(m.root, video, { kind: 'media', seriesId: series, episodeId: episode, index: 1 });
  db.prepare("INSERT INTO artifacts (source,series_id,episode_id,kind,episode_index,relative_path,size,identity,status,collected_at) VALUES (?,?,?,?,?,?,?,?,'ready',?)")
    .run(source, series, episode, 'media', 1, record.relativePath, record.size, JSON.stringify(record.identity), timestamp);
  db.close();
  const before = m.query("SELECT * FROM artifacts WHERE kind='media'");
  const preload = path.join(m.dataDir, 'guard.cjs');
  fs.writeFileSync(preload, [
    "const fs = require('node:fs');",
    "for (const method of ['openSync', 'statSync', 'lstatSync', 'readFileSync', 'realpathSync']) {",
    "  const fn = fs[method];",
    "  fs[method] = function(file, ...rest) {",
    "    if (/\\.mp4$/i.test(String(file))) throw new Error('video accessed');",
    "    return fn.call(this, file, ...rest);",
    "  };",
    "}",
  ].join('\n'));
  const apply = spawnSync(process.execPath, ['--require', preload, script, '--data-dir', m.dataDir, '--output-dir', m.root], { encoding: 'utf8' });
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(JSON.parse(apply.stdout).artifacts, 3);
  assert.deepEqual(m.query("SELECT * FROM artifacts WHERE kind='media'"), before);
  assert.equal(m.query('SELECT payload FROM download_tasks')[0].payload, 'not JSON');
  assert.deepEqual(fs.readFileSync(video), Buffer.alloc(110 * 1024, 33));
  assert.deepEqual(fs.readFileSync(unregistered), Buffer.alloc(110 * 1024, 22));
});

test('legacy files are renamed after an interrupted transaction while their original bytes stay archived', t => {
  const m = setup(t, original, true, true);
  const db = new DatabaseSync(m.database);
  db.exec("CREATE TRIGGER stop_rename BEFORE INSERT ON artifacts WHEN NEW.kind='comments' BEGIN SELECT RAISE(ABORT,'interrupt rename'); END;");
  assert.match(m.run().stderr, /interrupt rename/);
  assert.deepEqual(fs.readFileSync(m.file), m.raw);
  db.exec('DROP TRIGGER stop_rename');
  db.close();
  assert.equal(m.run().code, 0);
  assert.equal(fs.existsSync(m.file), false);
  assert.deepEqual(fs.readFileSync(m.archive), m.raw);
  assert.equal(m.run().stats.artifacts, 0);
  assert.deepEqual(m.query('SELECT kind,status FROM artifacts ORDER BY kind').map(Object.values),
    [['comments','ready'], ['danmaku','partial'], ['metadata','ready']]);
});

test('a previously split old discussion file can be renamed without generating a base file', t => {
  const doc = { ...original, kind: 'comments' };
  delete doc.public;
  delete doc.danmaku;
  const m = setup(t, doc, false, true);
  const old = m.file.replace('.metadata.json', '.comments.json');
  fs.renameSync(m.file, old);
  const result = m.run();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(m.sub), [`1_${episode}_comments.json`]);
  assert.equal(m.query('SELECT collected_at FROM artifacts')[0].collected_at, timestamp);
  assert.equal(m.run().stats.artifacts, 0);
});
