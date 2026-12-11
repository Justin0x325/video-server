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
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const database = path.join(root, 'state.sqlite');
  let store = openDownloadState(database);
  const work = { episodeId: '7609630308928867353', source: 'hongguo' };
  const sid = '7609630308928867352';
  store.planOutputs('first', sid, { metadataTotal: 1 }, [work]);
  store.planOutputs('second', sid, { metadataTotal: 1 }, [work]);
  const [first] = store.metadataWork();
  store.metadataCheckpoint(first, 'comments', { cursor: 'next', pages: [[]] });
  store.saveMetadataWork(first, { status: 'retry', retryAt: 10000 });
  store.close();

  store = openDownloadState(database);
  t.after(() => store.close());
  assert.equal(store.metadataWork()[0].batch, 'first');
  assert.equal(store.metadataCheckpoint(first, 'comments').cursor, 'next');
  store.saveMetadataWork(first, { status: 'completed' });
  assert.equal(store.metadataCheckpoint(first, 'comments'), null);
  assert.equal(store.metadataWork()[0].batch, 'second');
});
