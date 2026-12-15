const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { DOWNLOAD_STATE_FILE, openDownloadState } = require('./download-state');
const { createBatchRunner } = require('./batch-runner');
const { readEpisodeDirectory } = require('./selection-batch');

test('service batches use offset paging and keep persisted programme membership', () => {
  const state = openDownloadState(':memory:');
  try {
    const first = { id: 'first', origin: { kind: 'service' } };
    const second = { id: 'second', origin: { kind: 'service' } };
    const item = { seriesId: '123', source: 'hongguo' };
    state.createBatch(first, []);
    state.createBatch(second, [{ item }]);
    state.createBatch({ id: 'internal', origin: { kind: 'automatic' } }, []);
    assert.deepEqual(state.serviceBatchPage(0, 1), [second]);
    assert.deepEqual(state.serviceBatchPage(1, 1), [first]);
    assert.deepEqual(state.serviceBatchPage(2, 1), []);
    assert.deepEqual(state.listBatchItems(second.id, 1, 0)[0].item, item);
  } finally { state.close(); }
});

test('a new attempt excludes historical memberships and retains current sharing across restart', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-active-consumers-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  let state = openDownloadState(file);
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const item = { seriesId: '111' };
  const entry = { item, offset: 1, status: 'submitted' };
  for (const id of ['A', 'B', 'C']) state.createBatch({ id, run: id, trackEpisodes: true }, [{ item }]);
  const task = { id: 'ep', status: 'pending', desktopBatchId: 'A', desktopBatchRun: 'A',
    desktopBatchAdmission: 'download', downloadAttempt: 'first' };
  state.tasks.update([task]);
  state.commitItem('A', entry, [task.id], 1, [{ taskId: task.id, kind: 'download' }]);
  state.commitItem('B', entry, [task.id], 0, [{ taskId: task.id, kind: 'shared' }]);
  assert.deepEqual(state.taskConsumers(task).sort(), ['A', 'B']);
  state.tasks.update([{ ...task, status: 'completed', desktopBatchResult: 'downloaded' }]);
  Object.assign(task, { desktopBatchId: 'C', desktopBatchRun: 'C', downloadAttempt: 'repair', desktopBatchAdmission: 'repair' });
  state.tasks.update([task]);
  state.commitItem('C', entry, [task.id], 1, [{ taskId: task.id, kind: 'repair' }]);
  state.close();
  state = openDownloadState(file);
  assert.deepEqual(state.taskBatches(task.id), ['A', 'B', 'C']);
  assert.deepEqual(state.taskConsumers(state.tasks.read()[0]), ['C']);
  assert.deepEqual([...state.completedTaskIds('A')], [task.id]);
  assert.deepEqual([...state.completedTaskIds('B')], [task.id]);
  assert.equal(state.completedTaskIds('C').size, 0);

  state.close();
  const legacy = new DatabaseSync(file);
  legacy.exec('DROP TABLE download_batch_task_completions');
  legacy.close();
  state = openDownloadState(file);
  assert.deepEqual([...state.completedTaskIds('A')], [task.id]);
});

test('a batch reusing media while metadata is pending follows a repair on the same attempt', t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const item = { seriesId: '111' };
  const entry = { item, offset: 1, status: 'submitted' };
  for (const id of ['download', 'reuse']) state.createBatch({ id, run: id, trackEpisodes: true }, [{ item }]);
  const task = { id: 'ep', status: 'completed', desktopBatchId: 'download', desktopBatchRun: 'download',
    desktopBatchAdmission: 'download', downloadAttempt: 'first', metadata: { status: 'pending' } };
  state.tasks.update([task]);
  state.commitItem('reuse', entry, [task.id], 0, [{ taskId: task.id, kind: 'existing' }]);
  const repairing = { ...task, status: 'pending' };
  state.tasks.update([repairing]);
  assert.deepEqual(state.taskConsumers(repairing).sort(), ['download', 'reuse']);
  assert.deepEqual([...state.completedTaskIds('reuse')], [task.id]);
});

test('migrates delivered metadata and keeps it with the original batch across new audits and restart', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-metadata-history-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  let state = openDownloadState(file);
  t.after(() => { state?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const item = { seriesId: '111' };
  const entry = { item, offset: 1, status: 'submitted' };
  for (const id of ['original', 'new', 'failed']) state.createBatch({ id, run: id, trackEpisodes: true }, [{ item }]);
  const task = { id: 'ep', status: 'completed', desktopBatchId: 'original', desktopBatchRun: 'original',
    downloadAttempt: 'video', metadata: { status: 'completed' } };
  state.tasks.update([task]);
  state.commitItem('original', entry, [task.id], 1, [{ taskId: task.id, kind: 'download' }]);
  state.close();
  state = null;
  const legacy = new DatabaseSync(file);
  try { legacy.exec('ALTER TABLE download_batch_task_completions DROP COLUMN metadata'); }
  finally { legacy.close(); }

  state = openDownloadState(file);
  assert.deepEqual(state.completedTaskMetadata('original').get(task.id), { status: 'completed' });
  state.tasks.update([{ ...task, metadata: { status: 'pending', stage: 'base' } }]);
  state.commitItem('new', entry, [task.id], 0, [{ taskId: task.id, kind: 'existing' }]);
  state.close();
  state = null;
  state = openDownloadState(file);
  assert.deepEqual(state.completedTaskMetadata('original').get(task.id), { status: 'completed' });
  assert.equal(state.completedTaskMetadata('new').size, 0);

  const skipped = { status: 'skipped', reason: 'video_missing' };
  state.tasks.update([{ ...task, metadata: skipped }]);
  assert.deepEqual(state.completedTaskMetadata('original').get(task.id), { status: 'completed' });
  assert.deepEqual(state.completedTaskMetadata('new').get(task.id), skipped);

  state.saveBatch({ ...state.getBatch('new'), run: 'repair', preview: { id: 'confirmed' } });
  state.tasks.update([{ ...task, metadata: { status: 'pending' } }]);
  state.commitItem('new', { ...entry, confirmed: { id: 'confirmed' } }, [task.id], 0, [{ taskId: task.id, kind: 'existing' }]);
  state.commitItem('failed', entry, [task.id], 0, [{ taskId: task.id, kind: 'existing' }]);
  const failure = { status: 'failed', error: 'fixture' };
  state.tasks.update([{ ...task, metadata: failure }]);
  assert.deepEqual(state.completedTaskMetadata('original').get(task.id), { status: 'completed' });
  assert.deepEqual(state.completedTaskMetadata('new').get(task.id), failure);
  assert.deepEqual(state.completedTaskMetadata('failed').get(task.id), failure);

  // Recreate a database from the prior version, where only successful snapshots were stored.
  state.close();
  state = null;
  const beforeFailureHistory = new DatabaseSync(file);
  try { beforeFailureHistory.exec(`DELETE FROM initialized WHERE id=2;
    UPDATE download_batch_task_completions SET metadata=NULL WHERE batch IN ('new', 'failed');`); }
  finally { beforeFailureHistory.close(); }
  state = openDownloadState(file);
  assert.deepEqual(state.completedTaskMetadata('new').get(task.id), failure);
  assert.deepEqual(state.completedTaskMetadata('failed').get(task.id), failure);
});

test('preserves a partially selected category page after restart and never counts the same show twice', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-category-run-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  let state = openDownloadState(file);
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const id = 'category';
  const scan = { round: 1, maxPages: 1, maxSeries: 1, roundPages: 0, roundSeries: 0, pagesScanned: 0, selected: 0,
    nextPage: 4, remainder: null, duplicatePages: 0, attempts: 0, stopReason: null };
  state.createBatch({ id, run: 'test', page: 4, phase: 'catalog', scan }, []);
  const requested = [];
  const runner = () => createBatchRunner({ state, canWork: () => true, capacity: () => 0,
    async readPage(_job, page) {
      requested.push(page);
      return { entries: (page === 4 ? ['1', '1', '2'] : page === 5 ? ['1', '2', '3'] : ['3'])
        .map(seriesId => ({ seriesId })), hasMore: page < 9 };
    }, onChange() {}, onFailure: assert.fail });
  const resume = (maxPages, maxSeries) => {
    const job = state.getBatch(id);
    state.saveBatch({ ...job, phase: 'catalog', scan: { ...job.scan, round: job.scan.round + 1,
      maxPages, maxSeries, roundPages: 0, roundSeries: 0, stopReason: null } });
  };
  await runner().step();
  assert.equal(state.getBatch(id).scan.stopReason, 'series_limit');
  assert.equal(state.getBatch(id).scan.nextPage, 4);
  state.close();
  state = openDownloadState(file);
  resume(1, null);
  await runner().step();
  assert.deepEqual(requested, [4]);
  assert.equal(state.getBatch(id).scan.pagesScanned, 1);
  assert.equal(state.getBatch(id).scan.stopReason, 'page_limit');
  assert.equal(state.getBatch(id).scan.nextPage, 5);
  resume(null, 20);
  const final = runner();
  while (await final.step()) {}
  const finished = state.getBatch(id);
  assert.deepEqual(requested, [4, 5, 6, 7, 8]);
  assert.equal(finished.scan.stopReason, 'repeated_pages');
  assert.equal(finished.scan.nextPage, null);
  assert.equal(finished.scan.selected, 3);
  assert.deepEqual(state.listBatchItems(id, 10, 0).map(({ item }) => item.seriesId), ['1', '2', '3']);
});

test('retains category items and a retriable position if a later page stays unavailable', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-category-retry-'));
  const state = openDownloadState(path.join(directory, DOWNLOAD_STATE_FILE));
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const scan = { round: 1, maxPages: 2, maxSeries: null, roundPages: 0, roundSeries: 0, pagesScanned: 0, selected: 0,
    nextPage: 1, remainder: null, duplicatePages: 0, attempts: 0, stopReason: null };
  state.createBatch({ id: 'catalog', run: 'test', phase: 'catalog', page: 1, scan }, []);
  const run = createBatchRunner({ state, canWork: () => true, capacity: () => 0, pageRetryDelay: 0,
    async readPage(_job, page) {
      if (page === 2) throw new Error('测试超时');
      return { entries: [{ seriesId: '1' }], hasMore: true };
    }, onChange() {}, onFailure: assert.fail });
  while (await run.step()) {}
  const job = state.getBatch('catalog');
  assert.equal(job.phase, 'submit');
  assert.equal(job.scan.roundPages, 1);
  assert.equal(job.scan.nextPage, 2);
  assert.equal(job.scan.stopReason, 'catalog_error');
  assert.equal(job.scan.error, '测试超时');
  assert.equal(state.countItems(job.id).pending, 1);
});

test('migrates legacy downloads once and saves a batch of tasks larger than the old JSON limit', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-download-store-'));
  const file = path.join(directory, 'data.json');
  const store = require('../store');
  t.after(() => { store.init(path.join(directory, 'other.json')); fs.rmSync(directory, { recursive: true, force: true }); });
  const legacy = { settings: { download_quality: '720p' }, tasks: [{ id: 'legacy' }], series: [{ series_id: '123' }] };
  fs.writeFileSync(file, JSON.stringify(legacy));
  store.init(file, { separateDownloads: true, maxBytes: 2048 });
  const rows = Array.from({ length: 33000 }, (_, i) => ({ id: `episode-${i}`, title: 'a'.repeat(1024), status: 'pending' }));
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > 32 * 1024 * 1024);
  store.saveTaskChanges(rows);
  store.saveSeriesChanges([{ series_id: '456' }]);
  assert.throws(() => store.saveTaskChanges([{ id: 'rollback' }, {}]), /缺少唯一编号/);
  store.saveSettings({ ...store.getSettings(), root: directory });
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(config.downloadsInDatabase, true);
  assert.equal(Object.hasOwn(config, 'tasks'), false);
  store.init(file, { separateDownloads: true, maxBytes: 2048 });
  assert.equal(store.getTasks().length, 33001);
  assert.deepEqual(store.getSeries().map(row => row.series_id), ['456', '123']);
  assert.equal(store.getSettings().download_quality, '720p');
  store.saveTaskChanges([{ id: 'episode-0', status: 'completed' }], ['episode-1']);
  assert.equal(store.getTasks()[1].status, 'completed');
  assert.equal(store.getTasks().some(row => row.id === 'episode-1'), false);
});

test('resumes a staged batch after its tasks commit but before its checkpoint, and finishes submission', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-batch-run-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  let state = openDownloadState(file);
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  state.initialize();
  const item = { seriesId: '123', title: '甲剧' };
  const job = { id: 'id', label: '测试', run: 'first', phase: 'submit', paused: false, admitted: 0 };
  state.createBatch(job, [{ item }]);
  let slots = 160, count = 470, reads = 0;
  const admitted = new Set();
  const recorded = new Set();
  function runner() {
    return createBatchRunner({
      state, canWork: () => true, capacity: () => slots,
      episodeDirectory: readEpisodeDirectory,
      async readDetail(show) {
        reads++;
        const episodes = Array.from({ length: show.seriesId === '123' ? count : 2 }, (_, i) => ({
          vid: show.seriesId + ':' + (i + 1), vid_index: i + 1,
        }));
        return { series_id: show.seriesId, episodes };
      },
      async readPage(_job, page) {
        return { entries: [page === 1 ? item : { seriesId: '456', title: '乙剧' }], hasMore: page === 1 };
      },
      async admit(_job, _entry, episodes) {
        assert.ok(episodes.length <= 160);
        let added = 0;
        const taskIds = episodes.map(episode => {
          if (!admitted.has(episode.vid)) {
            admitted.add(episode.vid);
            recorded.add(episode.vid);
            added++;
          }
          return episode.vid;
        });
        return { taskIds, count: added };
      },
      onChange() {}, onFailure: error => { throw error; },
    });
  }
  let run = runner();
  const commit = state.commitItem.bind(state);
  state.commitItem = () => { throw Object.assign(new Error('simulated disk interruption'), { code: 'BATCH_STORAGE_ERROR' }); };
  assert.equal(await run.step(), true);
  assert.equal(recorded.size, 160);
  assert.equal(state.getBatch('id').paused, true);
  state.commitItem = commit;
  state.close();
  state = openDownloadState(file);
  state.saveBatch({ ...state.getBatch('id'), paused: false });
  assert.equal(state.nextItem('id').offset, 0);
  run = runner();
  await run.step();
  assert.equal(state.nextItem('id').offset, 160);
  slots = 0;
  assert.equal(await run.step(), false);
  slots = 160;
  await run.step();
  await run.step();
  await run.step();
  assert.equal(reads, 1);
  assert.equal(state.getBatch('id').phase, 'settled');
  assert.equal(state.taskIds('id').length, 470);
  assert.equal(recorded.size, 470);
});

test('records distinct reused and downloaded episodes across checkpoint replay and update rounds', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-batch-counts-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  let state = openDownloadState(file);
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const item = { seriesId: '123', title: '甲剧' };
  const job = { id: 'batch', run: 'first', createdAt: 123, phase: 'submit', admitted: 0, trackEpisodes: true };
  state.createBatch(job, [{ item }]);
  const pending = id => ({ id, status: 'pending', desktopBatchId: job.id, desktopBatchRun: job.run, desktopBatchAdmission: 'download' });
  const finish = (id, result) => ({ ...pending(id), status: 'completed', desktopBatchResult: result });
  state.tasks.update([pending('fresh'), pending('late-local')]);
  state.tasks.update([finish('fresh', 'downloaded'), finish('late-local', 'existing')]);
  state.close();
  state = openDownloadState(file);

  const entry = { item, detail: null, offset: 4, status: 'submitted' };
  const admissions = [
    { taskId: 'existing', kind: 'existing' },
    { taskId: 'queued', kind: 'shared' },
    { taskId: 'fresh', kind: 'download' },
    { taskId: 'late-local', kind: 'download' },
  ];
  for (let i = 0; i < 2; i++) state.commitItem(job.id, entry, admissions.map(row => row.taskId), 0, admissions);
  state.tasks.update([], ['fresh']);
  assert.deepEqual(state.episodeCounts(job), { existing: 2, shared: 1, required: 1, downloaded: 1, repaired: 0, repairPending: 0 });
  assert.equal(state.taskIds(job.id).length, 4);

  const next = { ...state.getBatch(job.id), run: 'second', admitted: 0 };
  state.saveBatch(next);
  state.tasks.update([finish('fresh', 'downloaded')]);
  assert.deepEqual(state.episodeCounts(next), { existing: 0, shared: 0, required: 0, downloaded: 0, repaired: 0, repairPending: 0 });
  assert.equal(state.getBatch(job.id).createdAt, 123);
  assert.equal(state.taskIds(job.id).length, 4);
  const legacy = { id: 'legacy', run: 'old', admitted: 5 };
  state.createBatch(legacy, []);
  assert.deepEqual(state.episodeCounts(legacy), { existing: null, shared: null, required: 5, downloaded: null, repaired: 0, repairPending: 0 });
});

test('first update of an older batch establishes a baseline and completed repairs survive restart and replay', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-batch-receipt-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  let state = openDownloadState(file);
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const item = { seriesId: '123', title: '旧剧' };
  const entry = { item, status: 'submitted', offset: 2 };
  const job = { id: 'batch', run: 'legacy', phase: 'settled', trackEpisodes: true };
  state.createBatch(job, [{ item }]);
  const next = { ...job, run: 'updated', phase: 'submit',
    update: { run: 'updated', newSeries: 0, newEpisodes: 0, untrackedSeries: 0 } };
  state.saveBatch(next);
  const repair = { id: 'repair', status: 'pending', desktopBatchId: job.id, desktopBatchRun: next.run, desktopBatchAdmission: 'repair' };
  const foundLocal = { ...repair, id: 'found-local' };
  const admissions = [repair, foundLocal].map(task => ({ taskId: task.id, kind: 'repair' }));
  state.tasks.update([repair, foundLocal]);
  assert.equal(state.episodeCounts(next).repairPending, 2);
  state.tasks.update([{ ...repair, status: 'completed', desktopBatchResult: 'downloaded' },
    { ...foundLocal, status: 'completed', desktopBatchResult: 'existing' }]);
  state.close();
  state = openDownloadState(file);
  for (let replay = 0; replay < 2; replay++)
    state.commitItem(job.id, entry, admissions.map(row => row.taskId), 0, admissions, [1, 2]);
  assert.deepEqual(state.episodeCounts(next), { existing: 1, shared: 0, required: 1, downloaded: 1, repaired: 1, repairPending: 0 });
  assert.deepEqual(state.getBatch(job.id).update, { run: 'updated', newSeries: 0, newEpisodes: 0, untrackedSeries: 1 });
});

test('deleting a running batch preserves shared tasks and lets the next batch proceed', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-batch-delete-'));
  const file = path.join(directory, DOWNLOAD_STATE_FILE);
  const state = openDownloadState(file);
  let timeout, runner, releaseRead;
  t.after(async () => {
    releaseRead?.();
    await runner?.stop();
    clearTimeout(timeout);
    state.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const item = { seriesId: '123', title: '甲剧' };
  const secondItem = { seriesId: '456', title: '乙剧' };
  const detail = { series_id: secondItem.seriesId, episodes: [{ vid: '4561', vid_index: 1 }] };
  const other = { id: 'keep', run: 'other-run', phase: 'submit', trackEpisodes: true };
  const removed = { id: 'remove', run: 'current-run', phase: 'submit', trackEpisodes: true };
  state.createBatch(other, [{ item: secondItem, detail }]);
  state.createBatch(removed, [{ item }]);
  const task = { id: 'shared', status: 'pending', desktopBatchId: removed.id, desktopBatchRun: removed.run };
  state.tasks.update([task]);
  state.commitItem(removed.id, { item, status: 'pending', offset: 0 }, [task.id], 0,
    [{ taskId: task.id, kind: 'shared' }]);
  let started, processed;
  const entered = new Promise(resolve => { started = resolve; });
  const finished = new Promise(resolve => { processed = resolve; });
  runner = createBatchRunner({
    state, canWork: () => true, capacity: () => 1, episodeDirectory: readEpisodeDirectory,
    async readDetail() { started(); await new Promise(release => { releaseRead = release; }); return detail; },
    async admit(job) { assert.equal(job.id, other.id); return { taskIds: [task.id], count: 0 }; },
    onChange() { if (state.countItems(other.id).submitted === 1) processed(); },
    onFailure: error => { throw error; },
  });
  const deadline = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('runner did not advance')), 1500); });
  runner.wake();
  await Promise.race([entered, deadline]);
  assert.deepEqual(state.listBatchItems(removed.id, 1, 0).map(({ item }) => item), [item]);
  assert.equal(state.deleteBatch(removed.id), true);
  assert.equal(state.deleteBatch(removed.id), false);
  runner.wake();
  releaseRead();
  await Promise.race([finished, deadline]);
  assert.equal(state.getBatch(removed.id), null);
  assert.deepEqual(state.listBatchItems(removed.id, 1, 0).map(({ item }) => item), []);
  assert.deepEqual(state.taskIds(removed.id), []);
  assert.equal(state.episodeCounts(removed).shared, 0);
  assert.deepEqual(state.taskIds(other.id), [task.id]);
  assert.deepEqual(state.tasks.read(), [task]);
});
test('startup selects only explicitly pending metadata and ignores completed video history', () => {
  const database = openDownloadState(':memory:');
  try {
    database.tasks.update([
      { id: 'old-video', status: 'completed', savePath: '/output/old.mp4' },
      { id: 'metadata-pending', status: 'completed', savePath: '/output/pending.mp4', metadata: { status: 'pending' } },
      { id: 'metadata-retry', status: 'completed', savePath: '/output/retry.mp4',
        metadata: { status: 'retry', stage: 'details', retryAt: 1234 } },
      { id: 'metadata-done', status: 'completed', metadata: { status: 'completed' } },
      { id: 'metadata-failed', status: 'completed', metadata: { status: 'failed' } },
      { id: 'metadata-skipped', status: 'completed', metadata: { status: 'skipped', reason: 'video_missing' } },
      { id: 'video-first', status: 'pending', metadata: { status: 'pending' } },
    ]);
    assert.deepEqual(database.pendingMetadataTaskIds().sort(), ['metadata-pending', 'metadata-retry']);
    const retry = database.tasks.read().find(task => task.id === 'metadata-retry');
    assert.equal(retry.savePath, '/output/retry.mp4');
    assert.deepEqual(retry.metadata, { status: 'retry', stage: 'details', retryAt: 1234 });
  } finally { database.close(); }
});

test('an occupied media queue does not stop planning metadata for subsequent series', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const id = 'combined', planned = [];
  state.createBatch({ id, run: 'test', phase: 'submit', origin: { type: 'outputs', outputs: ['media', 'metadata'] } },
    ['111', '222'].map(seriesId => ({ item: { seriesId } })));
  const worker = createBatchRunner({
    state, canWork: () => true, capacity: () => 0,
    async readDetail(item) { planned.push(item.seriesId); return { series: item.seriesId }; },
    episodeDirectory() { return { available: [{ vid: '12345', vid_index: 1 }] }; },
    admit: () => assert.fail('media queue is occupied'), onChange() {}, onFailure: assert.fail,
  });
  assert.equal(await worker.step(), true);
  assert.equal(await worker.step(), true);
  assert.equal(await worker.step(), false);
  assert.deepEqual(planned, ['111', '222']);
  assert.equal(state.countItems(id).pending, 2);
});
