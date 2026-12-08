const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const { test } = require('node:test');
const { startDownloadService } = require('./download-service');
const { openDownloadState } = require('./download-state');

test('a cancelled or timed-out App search does not cool down another caller', async () => {
  const { managedRequestOperation, requestContext, requestTime, throwIfAborted } = require('./request-signal');
  const source = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const definitions = source.slice(source.indexOf('let appSearchCooldownUntil'), source.indexOf('let newReleaseCooldownUntil'));
  const search = source.slice(source.indexOf('async function searchAtSourcePage('), source.indexOf('async function searchSeriesAtSource('));
  let appCalls = 0;
  let interrupted;
  const lookup = vm.runInNewContext(`${definitions}\n${search}\nsearchAtSourcePage;`, {
    requestContext, requestTime, throwIfAborted, normalizeSearchTitle: String,
    getCurrentSettings: () => ({ search_app_enabled: true }),
    require: () => ({ async searchApp() {
      appCalls++;
      if (interrupted) {
        interrupted.controller.abort(interrupted.reason);
        throwIfAborted(requestContext().signal);
      }
      return { results: [{ series_title: 'fixture' }] };
    } }),
    searchHongguo: async () => ({ results: [{ series_title: 'fixture' }] }),
  });

  for (const reason of [undefined, new DOMException('fixture timeout', 'TimeoutError')]) {
    const controller = new AbortController();
    interrupted = { controller, reason };
    const code = reason ? 'ETIMEDOUT' : 'ERR_CANCELED';
    await assert.rejects(managedRequestOperation({ operation: 'search', signal: controller.signal },
      () => lookup('fixture', { source: 'hongguo', page: 2, channel: 'app' })), { code });
    interrupted = undefined;
    const independent = await lookup('fixture', { source: 'hongguo', page: 1, fuzzy: false });
    assert.equal(independent.via, 'app');
  }
  assert.equal(appCalls, 4);
});

test('interactive requests have a wall deadline and remove their queued upstream work', async t => {
  const axios = require('axios');
  const { createRequestScheduler, installRequestScheduler, managedRequestOperation } = require('./hongguo-request-scheduler');
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, perMinute: 1, weights: [3, 1], log() {} });
  let sends = 0;
  const client = axios.create({ adapter: async config => {
    sends++;
    return { status: 200, headers: {}, data: {}, config };
  } });
  installRequestScheduler(client, scheduler);
  const upstream = 'https://hongguoduanju.com/api/search/result';
  await client.get(upstream);
  const token = 'lookup-timeout-test';
  const server = await startDownloadService({ token, port: 0, root: os.tmpdir(), interactiveTimeout: 50 }, {
    search: (_keyword, _options, signal) => managedRequestOperation({ operation: 'search', signal }, async () => {
      await client.get(upstream);
      return { success: true };
    }),
  });
  t.after(async () => {
    scheduler.close(); state.close();
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await stopped;
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/search?q=fixture`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'UPSTREAM_REQUEST_TIMEOUT');
  assert.equal(scheduler.snapshot().waiting, 0);
  assert.equal(sends, 1);
});

test('history and batch detail keep an old completion when the same episode is downloaded again', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const original = 'a'.repeat(64), shared = 'b'.repeat(64), replacement = 'c'.repeat(64);
  const seriesId = '7609630308928867352';
  const item = { seriesId };
  const entry = { item, status: 'submitted', offset: 1 };
  for (const id of [original, shared, replacement]) {
    state.createBatch({ id, run: id, phase: 'settled', trackEpisodes: true, origin: { kind: 'service', seriesId } }, [{ item }]);
  }
  const task = { id: 'same-episode', status: 'pending', desktopBatchId: original, desktopBatchRun: original,
    desktopBatchAdmission: 'download', downloadAttempt: 'initial', hongguoInfo: { series_id: seriesId, vid_index: 1 } };
  state.tasks.update([task]);
  state.commitItem(original, entry, [task.id], 1, [{ taskId: task.id, kind: 'download' }]);
  state.commitItem(shared, entry, [task.id], 0, [{ taskId: task.id, kind: 'shared' }]);
  state.tasks.update([{ ...task, status: 'completed', desktopBatchResult: 'downloaded' }]);

  const redownload = { ...task, desktopBatchId: replacement, desktopBatchRun: replacement,
    desktopBatchAdmission: 'repair', downloadAttempt: 'replacement' };
  state.tasks.update([redownload]);
  state.commitItem(replacement, entry, [task.id], 1, [{ taskId: task.id, kind: 'repair' }]);
  Object.assign(redownload, { status: 'downloading' });

  const source = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const parts = [
    source.slice(source.indexOf('function durableBatchTasks('), source.indexOf('function serviceHongguoCategory(')),
    source.slice(source.indexOf('function serviceDownloadBackend('), source.indexOf('const batchActions =')),
  ];
  const backend = vm.runInNewContext(`${parts.join('\n')}\nserviceDownloadBackend(state);`, {
    state, downloadTasks: [redownload], seriesRegistry: [], storageError: null, batchRunnerError: '', upstreamScheduler: null,
    batchTaskHeld: () => false, isTaskInFlight: () => true, hasCompleteTaskFile: () => false, safeErrorText: String,
    batchActions: new Set(), batchClosing: false, quitCleanup: false, retryDownloadBatch: async () => ({ success: true }),
    queueDownloadMetadata: () => assert.fail('a newer metadata attempt already exists'),
  });
  const token = 'batch-history-test';
  const server = await startDownloadService({ token, port: 0, root: os.tmpdir() }, backend);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const request = async (route, method = 'GET') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/download-jobs${route}`, {
      method, headers: { Authorization: `Bearer ${token}` },
    });
    return { status: response.status, body: await response.json() };
  };
  const get = request;
  const history = (await get('')).body.jobs;
  assert.deepEqual(history.map(job => [job.id, job.status, job.counts.completed, job.counts.downloading]), [
    [replacement, 'running', 0, 1], [shared, 'completed', 1, 0], [original, 'completed', 1, 0],
  ]);
  assert.deepEqual((await get(`/${original}`)).body.episodes, [{ index: 1, status: 'completed' }]);
  assert.equal((await get(`/${original}/files/${task.id}`)).status, 404);
  Object.assign(redownload, { status: 'failed', error: 'replacement failed' });
  assert.equal((await get(`/${replacement}`)).body.status, 'completed_with_errors');
  assert.equal((await get(`/${original}`)).body.status, 'completed');
  Object.assign(redownload, { status: 'completed', metadata: { status: 'pending' } });
  const downloaded = (await get(`/${replacement}`)).body;
  assert.equal(downloaded.status, 'completed');
  assert.equal(downloaded.deliveryStatus, 'downloaded');
  assert.equal(downloaded.episodes[0].fileId, task.id);
  assert.equal(downloaded.episodes[0].metadataStatus, 'pending');
  assert.equal(downloaded.episodes[0].metadataStage, 'base');
  redownload.metadata = { status: 'pending', stage: 'details' };
  assert.equal((await get(`/${replacement}`)).body.episodes[0].metadataStage, 'details');
  redownload.metadata = { status: 'completed' };
  const complete = (await get(`/${replacement}`)).body;
  assert.equal(complete.deliveryStatus, 'completed');
  assert.equal(complete.metadataCounts.completed, 1);
  assert.equal(complete.episodes[0].metadataStage, undefined);
  redownload.metadata = { status: 'skipped', reason: 'video_missing' };
  const skipped = (await get(`/${replacement}`)).body;
  assert.equal(skipped.status, 'completed');
  assert.equal(skipped.deliveryStatus, 'completed');
  assert.equal(skipped.metadataCounts.skipped, 1);
  assert.equal(skipped.metadataCounts.failed, 0);
  assert.equal(skipped.episodes[0].metadataSkipReason, 'video_missing');
  delete redownload.metadata;
  const legacy = (await get(`/${replacement}`)).body;
  assert.equal(legacy.metadataCounts.unknown, 1);
  assert.equal(legacy.metadataCounts.pending, 0);
  assert.equal(legacy.deliveryStatus, 'completed');

  redownload.metadata = { status: 'completed' };
  state.tasks.update([redownload]);
  redownload.metadata = { status: 'pending', stage: 'details' };
  state.tasks.update([redownload]);
  const audit = 'd'.repeat(64);
  state.createBatch({ id: audit, run: audit, phase: 'settled', trackEpisodes: true,
    origin: { kind: 'service', seriesId } }, [{ item }]);
  state.commitItem(audit, entry, [task.id], 0, [{ taskId: task.id, kind: 'existing' }]);
  const oldDelivery = (await get(`/${replacement}`)).body;
  const newDelivery = (await get(`/${audit}`)).body;
  assert.equal(oldDelivery.deliveryStatus, 'completed');
  assert.equal(oldDelivery.episodes[0].metadataStatus, 'completed');
  assert.equal(newDelivery.deliveryStatus, 'downloaded');
  assert.equal(newDelivery.episodes[0].metadataStatus, 'pending');
  assert.equal(newDelivery.episodes[0].fileId, oldDelivery.episodes[0].fileId);
  assert.equal((await get('')).body.jobs.find(job => job.id === replacement).deliveryStatus, 'completed');

  const secondFailure = 'e'.repeat(64), newerAudit = 'f'.repeat(64);
  const admitExisting = id => {
    state.createBatch({ id, run: id, phase: 'settled', trackEpisodes: true, origin: { kind: 'service', seriesId } }, [{ item }]);
    state.commitItem(id, entry, [task.id], 0, [{ taskId: task.id, kind: 'existing' }]);
  };
  admitExisting(secondFailure);
  redownload.metadata = { status: 'failed', stage: 'details', error: 'fixture exhausted retries' };
  state.tasks.update([redownload]);
  assert.equal((await get(`/${audit}`)).body.deliveryStatus, 'completed_with_errors');
  redownload.metadata = { status: 'pending', stage: 'details' };
  state.tasks.update([redownload]);
  admitExisting(newerAudit);
  assert.equal((await get(`/${newerAudit}`)).body.deliveryStatus, 'downloaded');
  assert.equal((await get(`/${audit}`)).body.episodes[0].metadataError, 'fixture exhausted retries');

  const retry = await request(`/${audit}/retry`, 'POST');
  assert.equal(retry.status, 202);
  assert.equal(retry.body.metadataCount, 1);
  assert.equal((await get(`/${audit}`)).body.episodes[0].metadataStatus, 'pending');
  redownload.metadata = { status: 'completed' };
  state.tasks.update([redownload]);
  assert.equal((await get(`/${audit}`)).body.deliveryStatus, 'completed');
  assert.equal((await get(`/${secondFailure}`)).body.deliveryStatus, 'completed_with_errors');
  assert.equal((await get(`/${newerAudit}`)).body.deliveryStatus, 'completed');
  assert.equal((await request(`/${secondFailure}/retry`, 'POST')).body.metadataCount, 1);
  assert.equal((await get(`/${secondFailure}`)).body.deliveryStatus, 'completed');
});

test('download service authenticates callers and preserves the entire Hongguo ID', async () => {
  const seriesId = '7609630308928867352';
  const id = 'a'.repeat(64);
  const previewId = 'b71d6172-ca1d-4746-8eae-8a24ac27db9d';
  const requests = [];
  const server = await startDownloadService({ token: 'private-test-token', port: 0, root: os.tmpdir() }, {
    submit(input) {
      requests.push(input);
      return { id, seriesId: input.seriesId, reused: requests.length > 1 };
    },
    hasJob: value => value === id,
    health: () => ({ success: true, worker: 'ready' }),
    listJobs: page => ({ jobs: [{ id, seriesId }], nextBefore: null, page }),
    getJobSeries: (value, page) => ({ id: value, series: [{ seriesId, status: 'submitted' }], nextOffset: null, page }),
    getJob: (value, page) => ({ id: value, seriesId, status: 'running', ...page }),
    search: async (keyword, options) => ({ success: true, results: [{ seriesId, title: keyword }], ...options }),
    getSeries: async input => ({ success: true, ...input }),
    listCategories: async source => ({ success: true, source }),
    getCategoryPage: async (request, page) => ({ success: true, ...request, page }),
    submitCategory: input => ({ id, ...input }),
    continueCategory: (value, input) => ({ success: true, id: value, ...input }),
    control: (value, action) => ({ success: true, id: value, action }),
    checkUpdate: value => ({ success: true, id: value, previewId, status: 'checking' }),
    applyUpdate: (value, confirmed) => confirmed === previewId ? { success: true, id: value, status: 'applying' }
      : { success: false, error: '核对已过期' },
    retry: async () => ({ success: true, count: 1 }),
    getFile: () => null,
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Bearer private-test-token' };
  const submit = data => fetch(url + '/v1/download-jobs', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': 'example' },
    body: JSON.stringify(data),
  });
  try {
    assert.equal((await fetch(url + '/v1/search?q=test')).status, 401);
    assert.equal((await fetch(url + '/v1/download-jobs')).status, 401);
    assert.equal((await submit({ seriesId: Number(seriesId) })).status, 400);
    assert.equal((await submit({ seriesId, source: 'hema' })).status, 400);
    const accepted = await submit({ seriesId });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.headers.get('location'), '/v1/download-jobs/' + id);
    assert.deepEqual(requests[0], { seriesId, source: 'hongguo', quality: 'auto', key: 'example' });
    assert.equal((await submit({ seriesId })).status, 200);
    const state = await fetch(url + accepted.headers.get('location'), { headers });
    assert.equal((await state.json()).seriesId, seriesId);
    const missing = await fetch(url + accepted.headers.get('location') + '/files/unavailable', { headers });
    assert.equal(missing.status, 404);
    const retry = await fetch(url + accepted.headers.get('location') + '/retry', { method: 'POST', headers });
    assert.equal(retry.status, 202);
    const search = await fetch(url + '/v1/search?q=' + encodeURIComponent('短剧'), { headers });
    assert.equal((await search.json()).results[0].title, '短剧');
    const request = (route, data) => fetch(url + route, { headers,
      ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }) });
    assert.deepEqual(await request('/v1/download-jobs').then(res => res.json()), {
      jobs: [{ id, seriesId }], nextBefore: null, page: { limit: 20 },
    });
    assert.deepEqual(await request('/v1/download-jobs?limit=3&before=15').then(res => res.json()).then(x => x.page), {
      before: 15, limit: 3,
    });
    for (const query of ['limit=0', 'limit=101', 'before=0', 'before=-1']) {
      assert.equal((await request('/v1/download-jobs?' + query)).status, 400);
    }
    const members = await request(`/v1/download-jobs/${id}/series?offset=20&limit=5`).then(res => res.json());
    assert.deepEqual(members, { id, series: [{ seriesId, status: 'submitted' }], nextOffset: null, page: { offset: 20, limit: 5 } });
    assert.equal((await request(`/v1/download-jobs/${id}/series?limit=101`)).status, 400);
    assert.equal((await request(`/v1/download-jobs/${id}/series`, {})).status, 404);
    assert.equal((await request('/v1/search?q=剧&channel=app&page=2')).status, 400);
    const cursor = { search_id: 'search', passback: '', next_offset: 30 };
    const next = await request('/v1/search?' + new URLSearchParams({ q: '短剧', channel: 'app', page: 2, cursor: JSON.stringify(cursor) }));
    assert.deepEqual((await next.json()).cursor, cursor);
    assert.equal((await (await request('/v1/series?source=xifan&seriesId=xifan:source:series')).json()).seriesId, 'xifan:source:series');
    assert.equal((await request('/v1/series?source=hema&seriesId=' + seriesId)).status, 400);
    assert.equal((await (await request('/v1/categories?source=hema')).json()).source, 'hema');
    assert.equal((await (await request('/v1/category-page?source=hema&category=0&page=2')).json()).page, 2);
    assert.equal((await request('/v1/category-download-jobs', { category: 'real-drama' })).status, 400);
    assert.equal((await request('/v1/category-download-jobs', { category: 'real-drama', maxSeries: 0 })).status, 400);
    const category = await request('/v1/category-download-jobs', { category: 'real-drama', startPage: 4, maxSeries: 1 });
    assert.equal(category.status, 202);
    assert.deepEqual(await category.json(), { id, source: 'hongguo', category: 'real-drama', genre: '', maxPages: null,
      maxSeries: 1, startPage: 4, quality: 'auto' });
    const continuation = await request(`/v1/download-jobs/${id}/continue`, { round: 2, maxPages: 2 });
    assert.equal(continuation.status, 202);
    assert.deepEqual(await continuation.json(), { success: true, id, round: 2, maxPages: 2, maxSeries: null });
    assert.equal((await request(`/v1/download-jobs/${id}?offset=30&limit=1`).then(res => res.json())).offset, 30);
    assert.equal((await request('/v1/health').then(res => res.json())).worker, 'ready');
    for (const action of ['pause', 'resume', 'cancel']) {
      const controlled = await request(`/v1/download-jobs/${id}/${action}`, {});
      assert.equal(controlled.status, 202);
      assert.equal(controlled.headers.get('location'), `/v1/download-jobs/${id}`);
      assert.equal((await controlled.json()).action, action);
    }
    const update = await request(`/v1/download-jobs/${id}/check-update`, {});
    assert.equal(update.status, 202);
    assert.equal((await update.json()).previewId, previewId);
    assert.equal((await request(`/v1/download-jobs/${id}/apply-update`, {})).status, 400);
    assert.equal((await request(`/v1/download-jobs/${id}/apply-update`, { previewId: 'a'.repeat(36) })).status, 409);
    assert.equal((await request(`/v1/download-jobs/${id}/apply-update`, { previewId })).status, 202);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
