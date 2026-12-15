const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDownloadState } = require('./download-state');
const { artifactRecord, currentArtifact, deleteArtifactFile } = require('./artifact-files');

test('artifact state and download completion commit together and deletion preserves task history', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-artifacts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = openDownloadState(path.join(root, 'state.sqlite'));
  t.after(() => store.close());
  const file = path.join(root, 'video.mp4');
  const seriesId = '7609630308928867352', episodeId = '7609630308928867353';
  const key = ['hongguo', seriesId, episodeId, 'media'];
  fs.writeFileSync(file, 'fixture');
  const artifact = artifactRecord(root, file, { seriesId, episodeId, index: 1, kind: 'media' });
  store.tasks.update([{ id: 'first', status: 'completed' }], [], [artifact]);
  assert.equal(currentArtifact(root, store.getArtifact(...key)), true);

  const deletion = store.markArtifactDeleting(...key);
  assert.equal(deletion.status, 'deleting');
  assert.equal(currentArtifact(root, deletion), false);
  assert.throws(() => store.tasks.update([{ id: 'second', status: 'completed' }], [], [artifact]), /正在删除/);
  assert.deepEqual(store.tasks.read().map(task => task.id), ['first']);
  deleteArtifactFile(root, deletion);
  store.finishArtifactDeletion(deletion);
  assert.equal(store.getArtifact(...key).status, 'deleted');
  assert.equal(store.tasks.read()[0].status, 'completed');
});

test('metadata checkpoints survive reopening and later batches wait for the same artifact', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-output-work-'));
  const database = path.join(root, 'state.sqlite');
  let store = openDownloadState(database);
  const work = { episodeId: '7609630308928867353', source: 'hongguo' };
  const sid = '7609630308928867352';
  for (const id of ['first', 'second']) {
    store.createBatch({ id, phase: 'settled', origin: { type: 'outputs', outputs: ['metadata'] } }, []);
    store.planOutputs(id, sid, { metadataTotal: 1 }, [work]);
  }
  const first = store.nextMetadataPart('comments');
  store.metadataCheckpoint(first, 'comments', { cursor: 'next', pages: [[]] });
  store.saveMetadataPart(first, { status: 'retry', retryAt: 10000 });
  store.close();

  store = openDownloadState(database);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.nextMetadataPart('comments').batch, 'first');
  assert.equal(store.metadataCheckpoint(first, 'comments').cursor, 'next');
  store.saveMetadataPart(first, { status: 'completed' });
  assert.equal(store.metadataCheckpoint(first, 'comments'), null);
  assert.equal(store.nextMetadataPart('comments').batch, 'second');
});

test('phase-one rows and checkpoints migrate to independent work without changing artifact identity', t => {
  const { DatabaseSync } = require('node:sqlite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-batch-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = path.join(root, 'state.sqlite');
  const old = new DatabaseSync(filename);
  old.exec(`CREATE TABLE artifacts (source TEXT,series_id TEXT,episode_id TEXT,kind TEXT,episode_index INTEGER,
      relative_path TEXT,size INTEGER,identity TEXT,status TEXT,PRIMARY KEY(source,series_id,episode_id,kind));
    CREATE TABLE download_batches(id TEXT PRIMARY KEY,payload TEXT);
    CREATE TABLE output_metadata(batch TEXT,series TEXT,episode TEXT,payload TEXT,status TEXT,retry_at INTEGER,
      attempts INTEGER,error TEXT,parts TEXT,PRIMARY KEY(batch,series,episode));
    CREATE TABLE output_checkpoints(batch TEXT,series TEXT,episode TEXT,part TEXT,payload TEXT,
      PRIMARY KEY(batch,series,episode,part));`);
  const batch = 'migrated', series = '7609630308928867352', episode = '7609630308928867353';
  const cooling = Date.now() + 30000;
  const priorFile = path.join(root, 'former-video.mp4');
  fs.writeFileSync(priorFile, 'test bytes');
  const before = artifactRecord(root, priorFile, { seriesId: series, episodeId: episode, index: 1, kind: 'media' });
  old.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?)')
    .run(before.source, series, episode, before.kind, before.index, before.relativePath,
      before.size, JSON.stringify(before.identity), 'ready');
  old.prepare('INSERT INTO download_batches VALUES (?,?)').run(batch,
    JSON.stringify({ id: batch, phase: 'settled', origin: { type: 'outputs', outputs: ['metadata'] } }));
  old.prepare('INSERT INTO output_metadata VALUES (?,?,?,?,?,?,?,?,?)').run(batch, series, episode,
    JSON.stringify({ source: 'hongguo', episodeId: episode }), 'retry', cooling, 2, 'test',
    JSON.stringify({ base: { status: 'completed' }, comments: { status: 'partial', retryAt: cooling, attempts: 2 },
      danmaku: { status: 'running' } }));
  const checkpoint = { cursor: 'already-seen', pages: [1, 2] };
  old.prepare('INSERT INTO output_checkpoints VALUES (?,?,?,?,?)').run(batch, series, episode, 'comments', JSON.stringify(checkpoint));
  old.close();
  const upgraded = openDownloadState(filename);
  assert.equal(upgraded.nextMetadataPart('base'), undefined);
  assert.equal(upgraded.nextMetadataPart('danmaku').status, 'pending');
  const comments = upgraded.nextMetadataPart('comments');
  assert.equal(comments.retry_at, cooling);
  assert.deepEqual(upgraded.metadataCheckpoint(comments, 'comments'), checkpoint);
  assert.equal(upgraded.batchTasks(batch).comments.retryAt, cooling);
  const record = upgraded.getArtifact('hongguo', series, episode, 'media');
  assert.ok(currentArtifact(root, record));
  assert.equal(record.identity, JSON.stringify(before.identity));
  assert.equal(record.collected_at, null);
  upgraded.close();
  const verify = new DatabaseSync(filename, { readOnly: true });
  assert.equal(verify.prepare('SELECT COUNT(*) n FROM batch_tasks WHERE batch_id=?').get(batch).n, 4);
  assert.deepEqual(verify.prepare('PRAGMA table_info(batch_tasks)').all().map(row => row.name),
    ['batch_id', 'task_type', 'status', 'progress', 'attempts', 'retry_at', 'error']);
  assert.equal(verify.prepare('SELECT COUNT(*) n FROM output_metadata_work WHERE batch=?').get(batch).n, 3);
  verify.close();
});
