// SPDX-License-Identifier: GPL-3.0-only
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { artifactRecord } = require('./artifact-files');
const { openDownloadState } = require('./download-state');

const first = '7609630308928867352';
const second = '7609630308928867353';
const episode = '7609630308928867360';
const source = 'hongguo';
const episodeInput = { source, episodeId: episode, episode: { vid_index: 1 } };
const seriesInput = { source, episodeId: '' };

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-collection-'));
  const database = path.join(root, 'state.sqlite');
  let state = openDownloadState(database);
  t.after(() => { state.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function batch(id, programs = [first], outputs = ['media', 'metadata']) {
    const job = { id, root, run: id, phase: 'submit', trackEpisodes: true, origin: { type: 'outputs', outputs } };
    state.createBatch(job, programs.map(seriesId => ({ item: { source, seriesId } })));
    return job;
  }
  function save(series, vid, kind, data, register = true) {
    const file = path.join(root, `${series}-${vid}-${kind}.json`);
    fs.writeFileSync(file, JSON.stringify(data));
    const record = artifactRecord(root, file, { seriesId: series, episodeId: vid, kind, index: vid ? 1 : null });
    if (register) state.registerArtifacts([record]);
    return { file, record };
  }
  function read(sql, ...params) {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return db.prepare(sql).all(...params).map(row => ({ ...row })); }
    finally { db.close(); }
  }
  function reopen() { state.close(); state = openDownloadState(database); }
  return { root, database, batch, save, read, reopen, get state() { return state; } };
}

const episodeDocument = series_id => ({ kind: 'episode', source, series_id, episode_id: episode, index: 1, public: { status: 'available' } });
const comments = { status: 'available', source: 'official', stop_reason: 'source_end', items: [] };
const danmaku = { status: 'available', stop_reason: 'timeline_end', truncated: false, items: [] };

function workItems(runtime, batch) {
  return runtime.read(`SELECT series_id,data_type,target_scope,episode_id,status FROM collection_work_items
    WHERE batch_id=? ORDER BY series_id,data_type,target_scope,episode_id`, batch);
}

function settleAdmission(state, batch, seriesId, task, kind) {
  state.commitItem(batch, { item: { source, seriesId }, status: 'submitted', offset: 1 },
    [task.id], kind === 'existing' ? 0 : 1, [{ taskId: task.id, kind }]);
}

test('persisted program tasks represent whole-program metadata and each missing episode target', t => {
  const runtime = setup(t);
  const { state } = runtime;
  runtime.batch('mixed', [first, second]);
  const { record: localVideo } = runtime.save(first, episode, 'media', 'locally verified');
  runtime.save(first, '', 'metadata', { source, kind: 'series', series_id: first,
    public: { status: 'available' }, episodes: [{ episode_id: episode, index: 1 }] });
  runtime.save(first, episode, 'metadata', episodeDocument(first));
  runtime.save(second, episode, 'metadata', episodeDocument(second));
  runtime.save(second, episode, 'comments', { ...episodeDocument(second), kind: 'comments', comments });
  runtime.save(second, episode, 'danmaku', { ...episodeDocument(second), kind: 'danmaku', danmaku });
  for (const series of [first, second])
    state.planOutputs('mixed', series, { mediaTotal: 1, metadataTotal: 1 }, [seriesInput, episodeInput]);
  const taskFor = (id, series, status, admission) => ({ id, status, downloadAttempt: id, desktopBatchId: 'mixed',
    desktopBatchRun: 'mixed', desktopBatchAdmission: admission, hongguoInfo: { series_id: series, vid: episode, vid_index: 1 } });
  const local = taskFor('local', first, 'completed', 'existing');
  const remote = taskFor('remote', second, 'pending', 'download');
  state.tasks.update([local, remote], [], [localVideo]);
  settleAdmission(state, 'mixed', first, local, 'existing');
  settleAdmission(state, 'mixed', second, remote, 'download');
  assert.deepEqual(workItems(runtime, 'mixed'), [
    { series_id: first, data_type: 'comments', target_scope: 'episode', episode_id: episode, status: 'pending' },
    { series_id: first, data_type: 'danmaku', target_scope: 'episode', episode_id: episode, status: 'pending' },
    { series_id: second, data_type: 'media', target_scope: 'episode', episode_id: episode, status: 'pending' },
    { series_id: second, data_type: 'metadata', target_scope: 'series', episode_id: '', status: 'pending' },
  ]);
  const persisted = runtime.read('SELECT series_id,data_type,status,progress FROM series_tasks WHERE batch_id=? ORDER BY series_id,data_type', 'mixed');
  assert.equal(persisted.length, 8);
  assert.equal(state.seriesTasks('mixed').get(first).metadata.completed, 2);
  assert.equal(state.seriesTasks('mixed').get(first).media.completed, 1);
  assert.equal(state.seriesTasks('mixed').get(second).comments.completed, 1);
  assert.equal(state.batchTasks('mixed').media.pending, 1);

  const { record: downloaded } = runtime.save(second, episode, 'media', 'freshly verified', false);
  state.tasks.update([{ ...remote, status: 'completed' }], [], [downloaded]);
  const durable = runtime.read('SELECT status,progress FROM series_tasks WHERE batch_id=? AND series_id=? AND data_type=?', 'mixed', second, 'media')[0];
  assert.equal(durable.status, 'completed');
  assert.equal(JSON.parse(durable.progress).completed, 1);
});

test('work changes persist immediately, restore independent checkpoints, and leave other batches isolated', t => {
  const runtime = setup(t);
  const job = runtime.batch('first', [first], ['metadata']);
  runtime.batch('other', [first], ['metadata']);
  for (const id of [job.id, 'other']) runtime.state.planOutputs(id, first, { metadataTotal: 1 }, [episodeInput]);
  const comment = runtime.state.nextMetadataPart('comments');
  runtime.state.metadataCheckpoint(comment, 'comments', { cursor: 'second-page' });
  const retryAt = Date.now() + 10_000;
  runtime.state.saveMetadataPart(comment, { status: 'retry', attempts: 2, retryAt, error: 'temporary' });
  const base = runtime.state.nextMetadataPart('base');
  assert.throws(() => runtime.state.saveMetadataPart(base, { status: 'completed' }), /未通过校验/);
  assert.equal(runtime.state.seriesTasks(job.id).get(first).metadata.completed, 0);
  const { record } = runtime.save(first, episode, 'metadata', episodeDocument(first), false);
  runtime.state.saveMetadataPart(base, { status: 'completed' }, [record]);
  const dm = runtime.state.nextMetadataPart('danmaku');
  runtime.state.saveMetadataPart(dm, { status: 'running' });
  runtime.state.saveBatch({ ...job, paused: true });
  assert.equal(runtime.state.seriesTasks(job.id).get(first).comments.status, 'paused');
  assert.equal(runtime.state.seriesTasks('other').get(first).comments.status, 'pending');
  runtime.reopen();
  runtime.state.saveBatch(job);
  const restored = runtime.state.seriesTasks(job.id).get(first);
  assert.equal(restored.metadata.status, 'completed');
  assert.equal(restored.danmaku.status, 'pending');
  assert.equal(restored.comments.status, 'retry');
  assert.equal(restored.comments.attempts, 2);
  assert.equal(restored.comments.retryAt, retryAt);
  assert.deepEqual(restored.comments.errors, [{ code: 'COLLECTION_FAILED', count: 1, retryAt }]);
  assert.deepEqual(runtime.state.metadataCheckpoint(comment, 'comments'), { cursor: 'second-page' });
  runtime.state.saveBatch({ ...job, cancelledAt: Date.now() });
  assert.equal(runtime.state.seriesTasks(job.id).get(first).comments.status, 'cancelled');
  assert.equal(runtime.state.nextMetadataPart('comments').batch, 'other');
});

test('deleted and changed files are selectively replanned while previous task results stay complete', t => {
  const runtime = setup(t);
  const base = runtime.save(first, episode, 'metadata', episodeDocument(first));
  const cm = runtime.save(first, episode, 'comments', { ...episodeDocument(first), kind: 'comments', comments });
  runtime.save(first, episode, 'danmaku', { ...episodeDocument(first), kind: 'danmaku', danmaku });
  runtime.batch('prior', [first], ['metadata']);
  runtime.state.planOutputs('prior', first, { metadataTotal: 1 }, [episodeInput]);
  assert.equal(workItems(runtime, 'prior').length, 0);
  fs.writeFileSync(base.file, 'corrupt JSON');
  fs.unlinkSync(cm.file);
  runtime.batch('repair', [first], ['metadata']);
  runtime.state.planOutputs('repair', first, { metadataTotal: 1 }, [episodeInput]);
  assert.deepEqual(workItems(runtime, 'repair').map(row => row.data_type), ['comments', 'metadata']);
  assert.equal(runtime.state.getArtifact(source, first, episode, 'metadata').status, 'invalid');
  assert.equal(runtime.state.getArtifact(source, first, episode, 'comments').status, 'invalid');
  assert.equal(runtime.state.getArtifact(source, first, episode, 'danmaku').status, 'ready');
  assert.equal(runtime.state.seriesTasks('prior').get(first).metadata.completed, 1);
  assert.equal(runtime.state.seriesTasks('repair').get(first).danmaku.completed, 1);
});

test('phase-two migration preserves historical media, metadata states and checkpoints on repeated opens', t => {
  const runtime = setup(t);
  const job = runtime.batch('history', [first]);
  const task = { id: 'historical-media', status: 'completed', hongguoInfo: { series_id: first, vid: episode, vid_index: 1 } };
  const checkpoint = JSON.stringify({ cursor: 'last-completed-page' });
  const old = new DatabaseSync(runtime.database);
  try {
    old.exec(`BEGIN; DELETE FROM initialized WHERE id=5; INSERT OR IGNORE INTO initialized VALUES (4);
      DELETE FROM collection_work_items; DELETE FROM series_tasks;
      CREATE TABLE output_metadata_work(batch TEXT,series TEXT,episode TEXT,part TEXT,status TEXT,attempts INTEGER,retry_at INTEGER,error TEXT);`);
    old.prepare('INSERT INTO download_tasks VALUES (?,?)').run(task.id, JSON.stringify(task));
    old.prepare('INSERT INTO download_batch_tasks VALUES (?,?)').run(job.id, task.id);
    old.prepare('INSERT INTO download_batch_task_completions(batch,task) VALUES (?,?)').run(job.id, task.id);
    old.prepare('UPDATE download_batch_items SET status=? WHERE batch=?').run('submitted', job.id);
    old.prepare('INSERT INTO output_metadata(batch,series,episode,payload) VALUES (?,?,?,?)')
      .run(job.id, first, episode, JSON.stringify(episodeInput));
    for (const [part, status] of [['base', 'completed'], ['comments', 'failed'], ['danmaku', 'running']]) {
      old.prepare('INSERT INTO output_metadata_work(batch,series,episode,part,status,attempts,retry_at) VALUES (?,?,?,?,?,?,?)')
        .run(job.id, first, episode, part, status, part === 'comments' ? 3 : 0, 0);
    }
    old.prepare('INSERT INTO output_checkpoints VALUES (?,?,?,?,?)').run(job.id, first, episode, 'danmaku', checkpoint);
    old.exec('COMMIT');
  } finally { old.close(); }
  for (let pass = 0; pass < 2; pass++) {
    runtime.reopen();
    const migrated = runtime.state.seriesTasks(job.id).get(first);
    assert.equal(migrated.media.status, 'completed', 'a historical result survives removal of the file');
    assert.equal(runtime.state.getArtifact(source, first, episode, 'media'), undefined);
    assert.equal(migrated.metadata.status, 'completed');
    assert.equal(migrated.comments.status, 'failed');
    assert.equal(migrated.comments.attempts, 3);
    assert.equal(migrated.danmaku.status, 'pending');
    assert.deepEqual(runtime.state.metadataCheckpoint(runtime.state.nextMetadataPart('danmaku'), 'danmaku'), JSON.parse(checkpoint));
    assert.equal(workItems(runtime, job.id).length, 4);
    assert.equal(runtime.read('SELECT COUNT(*) AS n FROM output_metadata_work WHERE batch=?', job.id)[0].n, 3);
  }
});

test('empty tasks are skipped and a terminal sample stays failed even if another type completes', t => {
  const runtime = setup(t);
  const { state } = runtime;
  for (const [batch, work] of [
    ['empty', []],
    ['sample', [{ ...episodeInput, parts: ['comments'] }]],
    ['some', [{ ...episodeInput, parts: ['comments'] }, seriesInput]],
  ]) {
    state.createBatch({ id: batch, root: runtime.root, phase: 'settled', origin: {
      type: 'outputs', outputs: ['metadata'], typesBySeries: { [first]: ['metadata', 'comments'] },
    } }, [{ item: { source, seriesId: first } }]);
    state.planOutputs(batch, first, { mediaTotal: 0, metadataTotal: work.length }, work);
    if (work.length) {
      const row = state.nextMetadataPart('comments');
      state.saveMetadataPart(row, { status: 'partial', retryAt: Date.now() + 1000 });
      assert.equal(state.seriesTasks(batch).get(first).comments.status, 'retry');
      state.saveMetadataPart(row, { status: 'partial' });
      const summary = state.seriesTasks(batch).get(first).comments;
      assert.equal(summary.status, 'failed');
      assert.equal(summary.completed, 0);
      assert.equal(summary.partial, 1);
    }
    const metadata = state.seriesTasks(batch).get(first).metadata;
    if (batch === 'some') {
      const { record } = runtime.save(first, '', 'metadata', { kind: 'series', source, series_id: first,
        public: { status: 'available' }, episodes: [{ episode_id: episode, index: 1 }] }, false);
      state.saveMetadataPart(state.nextMetadataPart('base'), { status: 'completed' }, [record]);
      assert.equal(state.seriesTasks(batch).get(first).metadata.status, 'completed');
    } else assert.equal(metadata.status, 'skipped');
  }
});

test('programme progress stays running between episodes and through worker restart', t => {
  const runtime = setup(t);
  const batch = 'between-episodes';
  const next = '7609630308928867361';
  runtime.batch(batch, [first], ['metadata']);
  runtime.state.planOutputs(batch, first, { metadataTotal: 2 }, [
    { ...episodeInput, parts: ['comments'] },
    { source, episodeId: next, episode: { vid_index: 2 }, parts: ['comments'] },
  ]);
  const check = expected => {
    assert.equal(runtime.state.seriesTasks(batch).get(first).comments.status, expected);
    assert.equal(runtime.state.batchTasks(batch).comments.status, expected);
  };
  check('pending');
  const row = runtime.state.nextMetadataPart('comments');
  runtime.state.saveMetadataPart(row, { status: 'running' });
  check('running');
  runtime.reopen();
  check('running');
  const { record } = runtime.save(first, episode, 'comments',
    { ...episodeDocument(first), kind: 'comments', comments }, false);
  runtime.state.saveMetadataPart(row, { status: 'completed' }, [record]);
  check('running');
  const progress = runtime.state.seriesTasks(batch).get(first).comments;
  assert.deepEqual([progress.completed, progress.running, progress.pending], [1, 0, 1]);
  runtime.reopen();
  check('running');
  const secondRow = runtime.state.nextMetadataPart('comments');
  assert.equal(secondRow.episode, next);
  runtime.state.saveMetadataPart(secondRow, { status: 'failed', error: 'fixture' });
  check('partial');
});

function servicePlan(runtime, id, operation = 'download', work = [seriesInput, episodeInput]) {
  const job = { id, root: runtime.root, run: id, phase: 'submit', operation, trackEpisodes: true,
    origin: { kind: 'service', type: 'outputs', outputs: ['metadata'] } };
  runtime.state.createBatch(job, [{ item: { source, seriesId: first } }]);
  runtime.state.planOutputs(id, first, { detail: { series_id: first, series_title: id } },
    work.map(input => ({ ...input, refresh: operation === 'update' })));
  return job;
}

test('service executions share programme and episode data, retries and failures, then detach after a terminal result', t => {
  const runtime = setup(t);
  servicePlan(runtime, 'a');
  const state = runtime.state;
  const comment = state.nextMetadataPart('comments');
  const stale = { ...comment };
  assert.ok(state.saveMetadataPart(comment, { status: 'running' }));
  assert.equal(state.saveMetadataPart(stale, { status: 'running' }), null);
  servicePlan(runtime, 'b', 'update');
  assert.equal(runtime.read('SELECT id FROM download_tasks').length, 4);
  assert.equal(runtime.read('SELECT DISTINCT execution_id FROM collection_work_items').length, 4);
  assert.equal(runtime.read('SELECT * FROM collection_work_items').length, 8);
  assert.equal(state.nextMetadataPart('comments'), undefined);
  state.metadataCheckpoint(comment, 'comments', { cursor: '12', pages: [1] });
  state.saveMetadataPart(comment, { status: 'retry', retryAt: Date.now() - 1, attempts: 1 });
  const retry = state.nextMetadataPart('comments');
  assert.equal(retry.attempts, 1);
  assert.equal(state.saveMetadataPart(comment, { status: 'failed' }), null);
  assert.ok(state.saveMetadataPart(retry, { status: 'running', attempts: 1 }));
  runtime.reopen();
  const recovered = runtime.state.nextMetadataPart('comments');
  assert.equal(recovered.execution_id, comment.execution_id);
  assert.equal(runtime.state.saveMetadataPart(retry, { status: 'failed' }), null);
  assert.equal(runtime.state.metadataCheckpoint(recovered, 'comments').cursor, '12');
  assert.ok(runtime.state.saveMetadataPart(recovered, { status: 'failed', error: 'fixture' }));
  for (const batch of ['a','b']) assert.equal(runtime.state.seriesTasks(batch).get(first).comments.failed, 1);
  assert.equal(runtime.state.nextMetadataPart('comments'), undefined);
  servicePlan(runtime, 'c', 'update');
  const fresh = runtime.state.nextMetadataPart('comments');
  assert.notEqual(fresh.execution_id, recovered.execution_id);
  assert.equal(runtime.state.metadataCheckpoint(fresh, 'comments'), null);
  assert.equal(runtime.state.tasks.read().length, 0);
  runtime.state.tasks.replace([]);
  assert.equal(runtime.read('SELECT * FROM download_tasks').length, 5);
  assert.equal(runtime.state.videoQueue.pending(), 0);
  assert.equal(runtime.state.knownDirectory(runtime.root, source, first).series_title, 'c');
  assert.equal(runtime.state.knownDirectory('other', source, first), null);
  assert.equal(runtime.state.knownDirectory(runtime.root, 'xifan', first), null);
});

test('successful shared collection commits both consumers, clears the checkpoint and only reuses for downloads', t => {
  const runtime = setup(t);
  const targets = [{ ...episodeInput, parts: ['comments'] }];
  const firstJob = servicePlan(runtime, 'a', 'download', targets);
  const state = runtime.state;
  const row = state.nextMetadataPart('comments');
  state.metadataCheckpoint(row, 'comments', { cursor: '32' });
  servicePlan(runtime, 'b', 'update', targets);
  state.saveBatch({ ...firstJob, paused: true });
  const other = state.nextMetadataPart('comments');
  assert.equal(other.batch, 'b');
  assert.equal(state.metadataCheckpoint(other, 'comments').cursor, '32');
  assert.ok(state.saveMetadataPart(other, { status: 'running' }));
  assert.throws(() => state.saveMetadataPart(other, { status: 'completed' }), /未通过校验/);
  const { record } = runtime.save(first, episode, 'comments',
    { ...episodeDocument(first), kind: 'comments', comments }, false);
  assert.ok(state.saveMetadataPart(other, { status: 'completed' }, [record]));
  assert.equal(state.metadataCheckpoint(row, 'comments'), null);
  for (const batch of ['a','b']) assert.equal(state.seriesTasks(batch).get(first).comments.completed, 1);
  servicePlan(runtime, 'c', 'download', targets);
  assert.equal(workItems(runtime, 'c').length, 0);
  assert.equal(state.seriesTasks('c').get(first).comments.completed, 1);
  servicePlan(runtime, 'd', 'update', targets);
  const fresh = state.nextMetadataPart('comments');
  assert.notEqual(fresh.execution_id, row.execution_id);
  assert.equal(fresh.refresh, 1);
});

test('video queue claims atomically, preserves series positions, respects holds and retains delayed retries on restart', t => {
  const runtime = setup(t);
  const video = (id, series_id, vid_index, more) => ({ id, status: 'pending', hongguoInfo: { series_id, vid_index }, ...more });
  runtime.state.tasks.update([video('a2', first, 2), video('b1', second, 1), video('a1', first, 1),
    video('a3', first, 3, { status: 'failed', retryAt: 5000, sourceRetries: 2 }),
    video('done', second, 2, { status: 'completed' }), video('failed', second, 3, { status: 'failed' })]);
  const queue = runtime.state.videoQueue;
  assert.equal(queue.pending(new Set(['a2'])), 2);
  assert.equal(queue.next(10, () => true), 'a1');
  assert.equal(queue.next(10, id => id !== 'a1'), 'b1');
  assert.equal(queue.claim('a1', 10).status, 'downloading');
  assert.equal(queue.claim('a1', 10), null);
  assert.equal(queue.claim('a3', 10), null);
  assert.equal(queue.nextRetry(10), 5000);
  assert.equal(queue.nextRetry(10, new Set(['a3'])), Infinity);
  runtime.reopen();
  const recovered = runtime.state.videoQueue;
  const retry = recovered.claim('a3', 5000);
  assert.equal(retry.sourceRetries, 2);
  assert.equal(retry.retryAt, undefined);
  assert.equal(recovered.pending(), 2);
  assert.equal(recovered.claim('done', 5000), null);
  assert.equal(recovered.claim('failed', 5000), null);
});

test('interrupted planning resumes by type without exposing or duplicating partially planned work', t => {
  const runtime = setup(t);
  const db = new DatabaseSync(runtime.database);
  try {
    db.exec(`CREATE TRIGGER fail_comments BEFORE INSERT ON collection_work_items
      WHEN NEW.data_type='comments' BEGIN SELECT RAISE(ABORT,'interrupted plan'); END`);
    assert.throws(() => servicePlan(runtime, 'partial'), /interrupted plan/);
    assert.equal(workItems(runtime, 'partial').length, 2);
    assert.equal(runtime.state.nextMetadataPart('base'), undefined);
    db.exec('DROP TRIGGER fail_comments');
  } finally { db.close(); }
  runtime.reopen();
  assert.ok(runtime.state.outputPlan('partial', first));
  assert.equal(workItems(runtime, 'partial').length, 4);
  assert.equal(runtime.read('SELECT id FROM download_tasks').length, 4);
  assert.equal(runtime.state.nextMetadataPart('base').batch, 'partial');
});

test('upgrade moves existing service checkpoints to a shared execution and preserves retry time', t => {
  const runtime = setup(t);
  const job = runtime.batch('previous', [first], ['metadata']);
  runtime.state.planOutputs(job.id, first, {}, [{ ...episodeInput, parts: ['comments'] }]);
  const old = runtime.state.nextMetadataPart('comments');
  runtime.state.metadataCheckpoint(old, 'comments', { cursor: 'before-upgrade' });
  const retryAt = Date.now() + 100000;
  runtime.state.saveMetadataPart(old, { status: 'partial', attempts: 1, retryAt });
  runtime.state.saveBatch({ ...job, origin: { ...job.origin, kind: 'service' } });
  runtime.reopen();
  const migrated = runtime.state.nextMetadataPart('comments');
  assert.ok(migrated.execution_id);
  assert.equal(migrated.retry_at, retryAt);
  assert.equal(runtime.state.saveMetadataPart(migrated, { status: 'running' }), null);
  runtime.reopen();
  const row = runtime.state.nextMetadataPart('comments');
  assert.equal(row.execution_id, migrated.execution_id);
  assert.equal(runtime.state.metadataCheckpoint(row, 'comments').cursor, 'before-upgrade');
});
