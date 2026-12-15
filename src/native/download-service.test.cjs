const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { startDownloadService } = require('./download-service');
const { openDownloadState } = require('./download-state');

test('top search keeps the first occurrence of each ID in upstream order', async () => {
  const { searchTopSeries } = require('./series-search');
  const { requestTime } = require('./request-signal');
  const source = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const start = source.indexOf('async function searchAtSource(');
  const cursor = { search_id: 'search', passback: '', next_offset: 2 };
  const row = (series_id, series_title) => ({ series_id, series_title });
  const first = [row('1', '其他剧名'), row('2', '带搜索词的剧名')];
  const calls = [];
  const lookup = vm.runInNewContext(source.slice(start, source.indexOf('\n}', start) + 2) + '; searchAtSource;', {
    searchHongguo: () => assert.fail('should keep the selected App channel'),
    require(name) {
      assert.equal(name, './src/native/hongguo-app-search');
      return { async searchApp(keyword, options) {
        calls.push({ keyword, ...options });
        const results = options.page === 1 ? first : [row('2', '重复剧目的新版标题'), row('3', '搜索词'), row('4', '超出限额')];
        return { success: true, results, hasMore: true, cursor };
      } };
    },
  });
  const deadline = requestTime() + 2000;
  const result = await searchTopSeries((page, token) => lookup('搜索词',
    { source: 'hongguo', channel: 'app', page, cursor: token, deadline }), { limit: 3, deadline });
  assert.deepEqual(result, { results: [...first, row('3', '搜索词')], partial: false, total: null });
  assert.deepEqual(calls, [
    { keyword: '搜索词', page: 1, cursor: null, deadline },
    { keyword: '搜索词', page: 2, cursor, deadline },
  ]);
});

test('top search stops on upstream exhaustion and reports later failures as partial', async () => {
  const { searchTopSeries } = require('./series-search');
  const { requestTime } = require('./request-signal');
  const results = [{ series_id: '1', series_title: 'fixture' }];
  const options = { limit: 100, deadline: requestTime() + 2000 };
  const first = { success: true, results, total: 1, hasMore: false };
  assert.deepEqual(await searchTopSeries(async page => {
    assert.equal(page, 1);
    return first;
  }, options), { results, total: 1, partial: false });
  assert.deepEqual(await searchTopSeries(async page => {
    if (page === 1) return { ...first, hasMore: true };
    throw new Error('上游查询超时');
  }, options), { results, total: 1, partial: true, error: '上游查询超时' });
  assert.deepEqual(await searchTopSeries(async page => {
    assert.ok(page <= 2);
    return { ...first, hasMore: true };
  }, options), { results, total: 1, partial: true, error: '来源重复返回同一页搜索结果' });
});

test('Hongguo search starts the fallback at page one and keeps partial results and cooldowns on their original channel', async t => {
  const { managedRequestOperation, RATE_LIMITED, requestTime, throwIfAborted } = require('./request-signal');
  const source = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const calls = [];
  const cursor = { next_offset: 1 };
  const backend = vm.runInNewContext(source.slice(source.indexOf('function serviceDownloadBackend('),
    source.indexOf('const batchActions =')) + '; serviceDownloadBackend({});', {
    getCurrentSettings: () => ({}), managedRequestOperation, RATE_LIMITED, requestTime, throwIfAborted,
    safeErrorText: String, seriesSearch: require('./series-search'),
    async searchAtSource(keyword, { channel, page, cursor: token }) {
      calls.push([channel, page, token]);
      if (keyword === 'cooldown') throw Object.assign(new Error('fixture cooldown'), { code: RATE_LIMITED, retryAt: 2000000000000 });
      if (channel === 'web' && (keyword === 'fallback' || page === 2)) throw new Error('HTTP 444');
      return { success: true, results: [{ series_id: String(page), series_title: `Fixture ${page}` }], hasMore: page === 1, cursor };
    },
  });
  const token = 'search-fallback-test';
  const server = await startDownloadService({ token, port: 0, root: os.tmpdir() }, backend);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const search = keyword => fetch(`http://127.0.0.1:${server.address().port}/v1/search?source=hongguo&q=${keyword}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  let response = await search('fallback');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results.map(row => row.seriesId), ['1', '2']);
  assert.deepEqual(calls.splice(0), [['web', 1, null], ['app', 1, null], ['app', 2, cursor]]);

  response = await search('partial');
  assert.equal(response.status, 200);
  const partial = await response.json();
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.results.map(row => row.seriesId), ['1']);
  assert.deepEqual(calls.splice(0), [['web', 1, null], ['web', 2, cursor]]);

  response = await search('cooldown');
  assert.equal(response.status, 502);
  assert.equal((await response.json()).retryAt, 2000000000000);
  assert.deepEqual(calls, [['web', 1, null]]);
});

test('Hongguo episode basics use the directory when App details are rejected and preserve the App count when available', async t => {
  const hongguo = require('./hongguo');
  const { readEpisodeMetadata } = require('./service-metadata');
  const { RATE_LIMITED } = require('./request-signal');
  const seriesId = '7609630308928867352', episodeId = '7609630308928867353';
  const episode = { vid: episodeId, vid_index: 2, title: 'Fixture', locked: true };
  let appError = Object.assign(new Error('fixture business refusal'), { code: 'BUSINESS_REJECTED' });
  let fallbackCalls = 0;
  t.mock.method(hongguo, 'fetchAppEpisodeDetails', async () => {
    if (appError) throw appError;
    return { series_id: seriesId, episodes: [{ ...episode, like_count: 12 }] };
  });
  t.mock.method(hongguo, 'fetchEpisodeList', async () => {
    fallbackCalls++;
    return { series_id: seriesId, episodes: [episode] };
  });
  const request = { source: 'hongguo', seriesId, episodeId };
  assert.deepEqual(await readEpisodeMetadata(request), { ...request, index: 2, title: 'Fixture', locked: true, likeCount: null });
  await assert.rejects(readEpisodeMetadata({ ...request, episodeId: '7609630308928867354' }), { code: 'EPISODE_NOT_FOUND' });
  appError = null;
  assert.equal((await readEpisodeMetadata(request)).likeCount, 12);
  appError = Object.assign(new Error('fixture cooldown'), { code: RATE_LIMITED });
  await assert.rejects(readEpisodeMetadata(request), { code: RATE_LIMITED });
  assert.equal(fallbackCalls, 2);
});

test('interactive requests have a wall deadline and remove their queued upstream work', async t => {
  const axios = require('axios');
  const { createRequestScheduler, installRequestScheduler, managedRequestOperation } = require('./hongguo-request-scheduler');
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, log() {} });
  let sends = 0;
  const client = axios.create({ adapter: async config => {
    sends++;
    return { status: 200, headers: {}, data: {}, config };
  } });
  installRequestScheduler(client, scheduler);
  const upstream = 'https://hongguoduanju.com/detail?series_id=12345678';
  await client.get(upstream, { hgQueue: 'metadata' });
  const token = 'lookup-timeout-test';
  const server = await startDownloadService({ token, port: 0, root: os.tmpdir(), interactiveTimeout: 50 }, {
    getSeriesMetadata: (_query, signal) => managedRequestOperation({ operation: 'metadata', signal }, async () => {
      await client.get(upstream, { hgQueue: 'metadata' });
      return { success: true, document: {} };
    }),
  });
  t.after(async () => {
    scheduler.close(); state.close();
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await stopped;
  });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/series/metadata?seriesId=12345678`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'UPSTREAM_REQUEST_TIMEOUT');
  assert.equal(scheduler.snapshot().queues.metadata.waiting, 0);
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
  const beforePersist = (await get(`/${replacement}`)).body;
  assert.equal(beforePersist.counts.queued, 1);
  assert.equal(beforePersist.counts.downloading, 0);
  state.tasks.update([redownload]);
  const programs = (await get(`/${replacement}/series`)).body.series;
  assert.equal(programs[0].tasks.media.running, 1);
  const history = (await get('')).body.jobs;
  assert.deepEqual(history.map(job => [job.id, job.status, job.counts.completed, job.counts.downloading]), [
    [replacement, 'running', 0, 1], [shared, 'completed', 1, 0], [original, 'completed', 1, 0],
  ]);
  assert.deepEqual((await get(`/${original}`)).body.episodes, [{ index: 1, status: 'completed' }]);
  assert.equal((await get(`/${original}/files/${task.id}`)).status, 404);
  Object.assign(redownload, { status: 'failed', error: 'replacement failed' });
  state.tasks.update([redownload]);
  assert.equal((await get(`/${replacement}`)).body.status, 'completed_with_errors');
  assert.equal((await get(`/${original}`)).body.status, 'completed');
  Object.assign(redownload, { status: 'completed', metadata: { status: 'pending' } });
  state.tasks.update([redownload]);
  const downloaded = (await get(`/${replacement}`)).body;
  assert.equal(downloaded.status, 'completed');
  assert.equal(downloaded.deliveryStatus, 'downloaded');
  assert.equal(downloaded.episodes[0].fileId, task.id);
  assert.equal(downloaded.episodes[0].metadataStatus, 'pending');
  assert.equal(downloaded.episodes[0].metadataStage, 'base');
  redownload.metadata = { status: 'pending', stage: 'details' };
  assert.equal((await get(`/${replacement}`)).body.episodes[0].metadataStage, 'details');
  redownload.metadata = { status: 'completed' };
  state.tasks.update([redownload]);
  const complete = (await get(`/${replacement}`)).body;
  assert.equal(complete.deliveryStatus, 'completed');
  assert.equal(complete.metadataCounts.completed, 1);
  assert.equal(complete.episodes[0].metadataStage, undefined);
  redownload.metadata = { status: 'skipped', reason: 'video_missing' };
  state.tasks.update([redownload]);
  const recorded = (await get(`/${replacement}`)).body;
  assert.equal(recorded.deliveryStatus, 'completed');
  assert.equal(recorded.metadataCounts.completed, 1);
  assert.equal(recorded.metadataCounts.failed, 0);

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
  const searches = [];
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
    search: async (keyword, options) => {
      searches.push({ keyword, ...options });
      return { success: true, results: [{ seriesId, title: keyword }], ...options };
    },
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
    const top = await request('/v1/search?q=fixture&source=hema&limit=100');
    assert.equal(top.status, 200);
    assert.deepEqual(await top.json(), {
      success: true, results: [{ seriesId, title: 'fixture' }], source: 'hema', limit: 100,
    });
    for (const query of ['page=1', 'page=2', 'cursor=anything', 'channel=app', 'limit=0', 'limit=101', 'limit=2.5']) {
      assert.equal((await request('/v1/search?q=fixture&' + query)).status, 400);
    }
    assert.deepEqual(searches, [
      { keyword: '短剧', source: 'hongguo', limit: 20 },
      { keyword: 'fixture', source: 'hema', limit: 100 },
    ]);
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

test('per-series HTTP submission plans only the requested targets and normalizes idempotency', async t => {
  const { createHash, randomUUID } = require('node:crypto');
  const { METADATA_PARTS, artifactKind } = require('./download-state');
  const { outputTaskTypes, partForType } = require('./collection-state');
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const main = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const code = main.slice(main.indexOf('function batchDetail('), main.indexOf('function startDownloadBatchRunner(')) +
    main.slice(main.indexOf('function serviceDownloadBackend('), main.indexOf('const batchActions ='));
  const { backend, plan } = vm.runInNewContext(code + '\n({ backend: serviceDownloadBackend(state), plan: planSeriesOutputs });', {
    state, createHash, randomUUID, METADATA_PARTS, artifactKind, outputTaskTypes, partForType, safeErrorText: String,
    selectionBatch: require('./selection-batch'), serviceOptions: { root: os.tmpdir() }, outputMetadataWorker: null,
    batchClosing: false, quitCleanup: false, storageError: null, batchActions: new Set(),
    persistSelectionBatch({ summary }, _locator, origin, id) {
      state.createBatch({ id, root: summary.root, quality: summary.quality, phase: 'submit', origin },
        summary.rows.map(item => ({ item })));
    },
  });
  const token = 'per-series-test';
  const server = await startDownloadService({ token, port: 0, root: os.tmpdir() }, backend);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = async (body, key) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/download-jobs`, {
      method: 'POST', body: JSON.stringify(body), headers: { Authorization: 'Bearer ' + token, 'Idempotency-Key': key },
    });
    return { status: res.status, data: await res.json() };
  };
  const ids = ['123456', '123457', '123458', '123459', '123460'];
  const all = ['media', 'metadata', 'comments', 'danmaku'];
  const items = [['comments'], ['danmaku'], ['metadata'], ['media'], all].map((types, i) =>
    ({ seriesId: ids[i], types }));
  const chosen = await post({ items }, 'mixed');
  assert.equal(chosen.status, 202);
  const job = state.getBatch(chosen.data.jobId);
  const expected = {
    [ids[0]]: ['comments'], [ids[1]]: ['danmaku'], [ids[2]]: ['metadata'],
    [ids[3]]: ['media'], [ids[4]]: ['comments', 'danmaku', 'media', 'metadata'],
  };
  for (const { item } of state.listBatchItems(job.id, 100, 0)) {
    const episodes = [{ series_id: item.seriesId, vid: item.seriesId + '0', vid_index: 1 }];
    plan(state, job, item, { series_id: item.seriesId, episodes });
    assert.deepEqual(Object.keys(state.seriesTasks(job.id).get(item.seriesId)), expected[item.seriesId]);
    const work = state.getMetadataWork(job.id, item.seriesId, episodes[0].vid);
    assert.deepEqual(work && Object.keys(JSON.parse(work.parts)).sort(), item.seriesId === ids[3] ? undefined
      : expected[item.seriesId].filter(type => type !== 'media').map(partForType).sort());
    assert.equal(!!state.getMetadataWork(job.id, item.seriesId, ''), expected[item.seriesId].includes('metadata'));
    assert.equal(state.outputPlan(job.id, item.seriesId).mediaTotal, Number(expected[item.seriesId].includes('media')));
  }
  assert.equal((await post({ items: [...items.slice(0, 4), { ...items[4], types: [...all].reverse() }, items[0]] }, 'mixed')).status, 200);
  assert.equal((await post({ items: [{ ...items[0], types: ['danmaku'] }, ...items.slice(1)] }, 'mixed')).status, 409);
  assert.equal((await post({ items, quality: '720p' }, 'mixed')).status, 409);
  const merged = await post({ items: [items[0], { seriesId: ids[0], types: ['danmaku'] }] }, 'merged');
  assert.deepEqual(state.getBatch(merged.data.jobId).origin.typesBySeries, { [ids[0]]: ['comments', 'danmaku'] });
  for (const invalid of [
    { items: [] }, { items: [{ seriesId: ids[0], types: [] }] },
    { items: [{ seriesId: ids[0], types: ['base'] }] }, { items: [{ seriesId: 123456, types: all }] },
    { items: Array(501).fill(items[0]) }, { items, seriesIds: ids }, { items, outputs: ['metadata'] },
  ]) assert.equal((await post(invalid, 'invalid')).status, 400, JSON.stringify(invalid).slice(0, 100));
  assert.equal((await post({ items: [{ seriesId: ids[3], types: ['media'] }] }, 'single-kind')).status, 202);
  assert.equal((await post({ items: [items[4]] }, 'all-kinds')).status, 202);

  const legacy = await post({ seriesIds: [ids[0]], outputs: ['metadata'] }, 'legacy-batch');
  assert.equal(legacy.status, 202);
  const oldBatch = state.getBatch(legacy.data.jobId);
  assert.deepEqual(outputTaskTypes(oldBatch.origin, ids[0]), ['metadata', 'comments', 'danmaku']);
  assert.equal((await post({ items: [{ seriesId: ids[0], types: ['metadata', 'comments', 'danmaku'] }] }, 'legacy-batch')).status, 200);
  const oldSingle = await post({ seriesId: ids[1] }, 'legacy-single');
  assert.equal(oldSingle.status, 202);
  assert.equal(oldSingle.data.seriesId, ids[1]);
  assert.equal((await post({ seriesId: ids[1] }, 'legacy-single')).status, 200);
});
