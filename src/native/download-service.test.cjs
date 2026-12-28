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
    source.indexOf('function isTaskInFlight(')) + '; serviceDownloadBackend({});', {
    getCurrentSettings: () => ({}), managedRequestOperation, RATE_LIMITED, requestTime, throwIfAborted,
    safeErrorText: String, playbackSourceOrder: require('./source-order'), seriesSearch: require('./series-search'),
    async searchAtSource(keyword, { channel, page, cursor: token }) {
      calls.push([channel, page, token]);
      if (keyword === 'failed-empty' && channel === 'openhongguo') throw new Error('network');
      if (keyword === 'all-empty' || keyword === 'failed-empty' ||
          (keyword === 'tab-hit' && channel === 'openhongguoAll') ||
          (keyword === 'app-hit' && channel.startsWith('openhongguo')) ||
          (keyword === 'web-hit' && channel !== 'web')) {
        return { success: true, results: [], hasMore: false, total: 0 };
      }
      if (keyword === 'cooldown') throw Object.assign(new Error('fixture cooldown'), { code: RATE_LIMITED, retryAt: 2000000000000 });
      if (keyword === 'limited') throw Object.assign(new Error('anonymous'), { code: 'ANONYMOUS_LIMITED', retryable: false });
      if ((keyword === 'fallback' && channel.startsWith('openhongguo')) ||
          (keyword === 'partial' && page === 2)) throw new Error('HTTP 444');
      return { success: true, results: [{ series_id: String(page), series_title: `Fixture ${page}` }], hasMore: page === 1, cursor };
    },
  });
  const token = 'search-fallback-test';
  const server = await startDownloadService({ token, port: 0, root: os.tmpdir() }, backend);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const search = keyword => fetch(`http://127.0.0.1:${server.address().port}/v1/search?source=hongguo&q=${keyword}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const firstPages = [['openhongguoAll', 1, null], ['openhongguo', 1, null], ['app', 1, null], ['web', 1, null]];
  for (const [keyword, channel, count] of [['all-hit', 'openhongguoAll', 1], ['tab-hit', 'openhongguo', 2],
    ['app-hit', 'app', 3], ['web-hit', 'web', 4]]) {
    const hit = await search(keyword);
    assert.equal(hit.status, 200);
    assert.deepEqual((await hit.json()).results.map(row => row.seriesId), ['1', '2']);
    assert.deepEqual(calls.splice(0), [...firstPages.slice(0, count), [channel, 2, cursor]]);
  }
  const empty = await search('all-empty');
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).results, []);
  assert.deepEqual(calls.splice(0), firstPages);
  assert.equal((await search('failed-empty')).status, 502);
  assert.deepEqual(calls.splice(0), firstPages);

  let response = await search('fallback');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results.map(row => row.seriesId), ['1', '2']);
  assert.deepEqual(calls.splice(0), [...firstPages.slice(0, 3), ['app', 2, cursor]]);

  response = await search('partial');
  assert.equal(response.status, 200);
  const partial = await response.json();
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.results.map(row => row.seriesId), ['1']);
  assert.deepEqual(calls.splice(0), [firstPages[0], ['openhongguoAll', 2, cursor]]);
  assert.equal((await search('limited')).status, 502);
  assert.deepEqual(calls.splice(0), [firstPages[0]]);

  response = await search('cooldown');
  assert.equal(response.status, 429);
  assert.equal((await response.json()).code, RATE_LIMITED);
  assert.ok(Number(response.headers.get('Retry-After')) > 0);
  assert.deepEqual(calls, [firstPages[0]]);
});

test('episode basics distinguish upstream failures from missing source capabilities', async t => {
  const hongguo = require('./hongguo');
  const { readEpisodeMetadata } = require('./service-metadata');
  const { RATE_LIMITED } = require('./request-signal');
  const seriesId = '7609630308928867352', episodeId = '7609630308928867353';
  const episode = { vid: episodeId, vid_index: 2, title: 'Fixture', locked: true };
  let sdkError = Object.assign(new Error('fixture business refusal'), { code: 'BUSINESS_REJECTED' });
  let fallbackCalls = 0;
  t.mock.method(hongguo, 'fetchSdkEpisodeDetails', async () => {
    if (sdkError) throw sdkError;
    return { series_id: seriesId, episodes: [{ ...episode, like_count: 12 }] };
  });
  t.mock.method(hongguo, 'fetchEpisodeList', async () => {
    fallbackCalls++;
    return { series_id: seriesId, episodes: [episode] };
  });
  const request = { source: 'hongguo', seriesId, episodeId };
  await assert.rejects(readEpisodeMetadata(request), { code: 'VIDEO_DETAIL_REQUEST_FAILED' });
  const directory = await readEpisodeMetadata({ ...request, source: 'xifan' });
  assert.deepEqual([directory.kind, directory.series_id, directory.episode_id, directory.index, directory.locked],
    ['episode', seriesId, episodeId, 2, true]);
  assert.equal(directory.public.status, 'unavailable');
  assert.equal(directory.public.code, 'SOURCE_UNSUPPORTED');
  await assert.rejects(readEpisodeMetadata({ ...request, episodeId: '7609630308928867354' }), { code: 'EPISODE_NOT_FOUND' });
  sdkError = null;
  assert.equal((await readEpisodeMetadata(request)).public.like_count, 12);
  sdkError = Object.assign(new Error('fixture cooldown'), { code: RATE_LIMITED });
  await assert.rejects(readEpisodeMetadata(request), { code: RATE_LIMITED });
  assert.equal(fallbackCalls, 5);
});

test('programme basics count the entire directory and reject incomplete catalogues', async t => {
  const hongguo = require('./hongguo');
  const { readSeriesMetadata } = require('./service-metadata');
  const seriesId = 'hema:123456';
  const request = { source: 'hema', seriesId };
  const directory = { series_id: seriesId, tags: [], completion_status: 'unknown',
    episodes: [{ vid: seriesId + ':1', vid_index: 1 }, { vid: seriesId + ':2', vid_index: 2, locked: true }],
    total: 2, episode_count: 5 };
  const fetch = t.mock.method(hongguo, 'fetchEpisodeList', async (_id, options) => {
    assert.equal(options.metadata, true);
    return directory;
  });
  const live = await readSeriesMetadata(request);
  const planned = await readSeriesMetadata({ ...request, directory });
  assert.equal(fetch.mock.callCount(), 1);
  for (const key of ['total_episodes', 'listed_episodes', 'downloadable_episodes', 'locked_episodes'])
    assert.equal(live[key], planned[key]);
  assert.deepEqual([live.total_episodes, live.listed_episodes, live.downloadable_episodes, live.locked_episodes], [5, 2, 1, 1]);
  await assert.rejects(readSeriesMetadata({ ...request, directory: { ...directory, tags: null } }),
    { code: 'UPSTREAM_INCOMPLETE_METADATA' });
  await assert.rejects(readSeriesMetadata({ ...request, directory: { ...directory, episodes: [
    { ...directory.episodes[0], vid: 'hema:654321:1' },
  ] } }), { code: 'UPSTREAM_INCOMPLETE_METADATA' });
});

test('programme basics use the verified episode player when both programme pages lack router data', async t => {
  const axios = require('axios');
  const { readSeriesMetadata } = require('./service-metadata');
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async () => ({}));
  const seriesId = '761234560090001', episodeId = '761234560090002';
  const directory = { series_id: seriesId, total: 1, episodes: [{ vid: episodeId, vid_index: 1 }] };
  let returnedVid = episodeId;
  const routes = [];
  t.mock.method(axios, 'get', async url => {
    const route = new URL(url).pathname;
    routes.push(route);
    if (route === '/detail' || route === `/player/${seriesId}`) return { data: '<title>404</title>' };
    assert.equal(route, `/player/${seriesId}/${episodeId}`);
    return { data: `window._ROUTER_DATA=${JSON.stringify({ loaderData: { player: {
      vid: returnedVid, seriesDetail: { series_id: seriesId, series_name: 'Fixture', episode_cnt: 1 },
    } } })}` };
  });
  const request = { source: 'hongguo', seriesId, directory };
  const document = await readSeriesMetadata(request);
  assert.equal(document.public.status, 'available');
  assert.equal(document.episodes[0].episode_id, episodeId);
  assert.deepEqual(routes, ['/detail', `/player/${seriesId}`, `/player/${seriesId}/${episodeId}`]);
  returnedVid = '761234560090003';
  await assert.rejects(readSeriesMetadata({ ...request, refresh: true }), { code: 'PUBLIC_DETAILS_INVALID', retryable: false });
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
    getSeries: (_query, signal) => managedRequestOperation({ operation: 'metadata', signal }, async () => {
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
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/series?seriesId=12345678`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'UPSTREAM_REQUEST_TIMEOUT');
  assert.equal(scheduler.snapshot().queues.metadata.waiting, 0);
  assert.equal(sends, 1);
});

function fixtureBackend(state, root) {
  const { createHash, randomUUID } = require('node:crypto');
  const { METADATA_PARTS, artifactKind } = require('./download-state');
  const { outputTaskTypes, partForType, outputsForTypes } = require('./collection-state');
  const source = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const code = source.slice(source.indexOf('function batchDetail('), source.indexOf('function startDownloadBatchRunner(')) +
    source.slice(source.indexOf('function batchOperation('), source.indexOf('function isTaskInFlight('));
  return vm.runInNewContext(code + '\n({ backend: serviceDownloadBackend(state), plan: planSeriesOutputs });', {
    state, createHash, randomUUID, METADATA_PARTS, artifactKind, outputTaskTypes, partForType, outputsForTypes,
    safeErrorText: String, getCurrentSettings: () => ({}),
    selectionBatch: require('./selection-batch'), serviceOptions: { root }, outputMetadataWorker: null,
    batchClosing: false, quitCleanup: false, storageError: null,
    persistSelectionBatch({ summary }, _locator, origin, id) {
      state.createBatch({ id, operation: origin.operation, createdAt: Date.now(), root, quality: summary.quality,
        phase: 'submit', origin }, summary.rows.map(item => ({ item })));
    },
  });
}

async function fixtureServer(t, backend) {
  const token = 'api-fixture-test';
  const server = await startDownloadService({ token, port: 0 }, backend);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (route, { body, key, unauthorized = false } = {}) => {
    const result = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(!unauthorized && { Authorization: 'Bearer ' + token }), ...(key && { 'Idempotency-Key': key }) },
    });
    return { status: result.status, data: await result.json(), location: result.headers.get('Location') };
  };
}

test('jobs share one cross-source contract, with normalized idempotency and paged programme task summaries', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const { backend, plan } = fixtureBackend(state, os.tmpdir());
  const request = await fixtureServer(t, backend);
  const download = '/v1/download-jobs';
  const update = '/v1/update-jobs';
  const items = [
    { source: 'hongguo', seriesId: '123456', types: ['metadata'] },
    { source: 'xifan', seriesId: 'xifan:test:drama', types: ['media', 'comments'] },
    { source: 'hema', seriesId: 'hema:123456', types: ['danmaku'] },
    { source: 'hongguo', seriesId: '123456', types: ['comments'] },
  ];
  const first = await request(download, { body: { items }, key: 'same' });
  assert.equal(first.status, 202, JSON.stringify(first.data));
  assert.equal(first.location, download + '/' + first.data.batchId);
  const again = await request(download, { body: { items: [...items].reverse() }, key: 'same' });
  assert.deepEqual(again.data, { ...first.data, reused: true });
  assert.equal(again.status, 200);
  assert.equal((await request(update, { body: { items }, key: 'same' })).status, 409);
  assert.equal((await request(download, { body: { items: items.slice(0, 3) }, key: 'same' })).status, 409);
  assert.equal((await request(download, { body: { items: [] } })).status, 400);
  assert.equal((await request(update, { body: { items: [{ ...items[0], episodeId: '123457' }] } })).status, 400);
  assert.equal((await request(download, { body: { items: [{ ...items[0], seriesId: 123456 }] } })).status, 400);
  assert.equal((await request(download, { body: { items: [{ ...items[0], types: ['base'] }] } })).status, 400);
  assert.equal((await request(download, { body: { items: Array(501).fill(items[0]) } })).status, 400);

  const refresh = await request(update, { body: { items }, key: 'new' });
  assert.equal(refresh.status, 202);
  const job = state.getBatch(refresh.data.batchId);
  const programmes = state.listBatchItems(job.id, 10, 0);
  assert.equal(programmes.length, 3);
  for (const { item } of programmes) {
    const episodeId = item.source === 'hongguo' ? '123466' : item.seriesId + ':1';
    plan(state, job, item, { series_id: item.seriesId, episodes: [{ vid: episodeId, vid_index: 1 }] });
    const tasks = state.seriesTasks(job.id).get(item.seriesId);
    assert.deepEqual(Object.keys(tasks), item.source === 'hongguo' ? ['comments','metadata']
      : item.source === 'xifan' ? ['comments','media'] : ['danmaku']);
    assert.ok(Object.values(tasks).every(task => task.operation === 'update'));
    if (item.source === 'hongguo') assert.equal(tasks.metadata.target, 2);
  }
  const detail = await request(refresh.location + '?offset=1&limit=1');
  assert.equal(detail.status, 200);
  assert.equal(detail.data.seriesTotal, 3);
  assert.equal(detail.data.operation, 'update');
  assert.match(detail.data.createdAt, /Z$/);
  assert.equal(detail.data.items[0].source, 'xifan');
  assert.equal(detail.data.nextOffset, 2);
  assert.deepEqual(detail.data.items[0].tasks.media, { status: 'pending', total: 1, completed: 0, failed: 0, skipped: 0 });
  const history = await request(download + '?offset=1&limit=1');
  assert.equal(history.data.jobs[0].batchId, first.data.batchId);
  assert.equal(history.data.nextOffset, null);
  assert.equal('items' in history.data.jobs[0], false);
  assert.equal(history.data.jobs[0].seriesPending, 3);
  assert.equal(detail.data.items[0].status, 'pending');
  const { items: pageItems, nextOffset, ...summary } = detail.data;
  assert.deepEqual((await request(download + '?limit=1')).data.jobs[0], summary);
  assert.equal((await request(download, { unauthorized: true })).data.code, 'UNAUTHORIZED');
  assert.equal((await request(first.location + '/series')).status, 404);
  assert.equal((await request(first.location + '/files/test')).status, 404);
  assert.equal((await request(first.location + '/retry', { body: {} })).status, 404);
});

test('each job item selects series or all episode metadata independently of other types', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const { backend, plan } = fixtureBackend(state, os.tmpdir());
  const request = await fixtureServer(t, backend);
  const source = 'hongguo';
  const items = [
    { source, seriesId: '123456', types: ['metadata', 'comments'], metadataScope: 'series' },
    { source, seriesId: '123457', types: ['metadata'], metadataScope: 'episodes' },
    { source, seriesId: '123458', types: ['metadata'] },
  ];
  for (const operation of ['download', 'update']) {
    const submitted = await request('/v1/' + operation + '-jobs', { body: { items } });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.data));
    const job = state.getBatch(submitted.data.batchId);
    for (const { item } of state.listBatchItems(job.id, 10, 0)) {
      const episodes = [1, 2, 3].map(i => ({ vid: String(780000 + i), vid_index: i, locked: i === 3 }));
      plan(state, job, item, { series_id: item.seriesId, episodes });
      const work = vid => state.getMetadataWork(job.id, item.seriesId, vid);
      assert.equal(!!work(''), item.seriesId !== '123457');
      assert.equal(work('780003'), undefined);
      for (const vid of ['780001', '780002']) {
        const payload = JSON.parse(work(vid).payload);
        assert.deepEqual(payload.parts, item.seriesId === '123456' ? ['comments'] : ['base']);
        assert.equal(payload.refresh, operation === 'update');
      }
    }
    const detail = await request(submitted.location);
    assert.deepEqual(detail.data.items.map(item => item.tasks.metadata.total), [1, 2, 3]);
    assert.equal(detail.data.items[0].tasks.comments.total, 2);
  }
});

test('metadata scopes merge by union and keep the original idempotency identity for both', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const { backend } = fixtureBackend(state, os.tmpdir());
  const request = await fixtureServer(t, backend);
  const item = { source: 'hongguo', seriesId: '123456', types: ['metadata'] };
  const series = { ...item, metadataScope: 'series' };
  const episodes = { ...item, metadataScope: 'episodes' };
  const comments = { ...item, types: ['comments'] };
  const post = (items, key) => request('/v1/download-jobs', { body: { items }, key });
  assert.equal((await post([item], 'old')).status, 202);
  assert.equal((await post([{ ...item, metadataScope: 'both' }], 'old')).status, 200);
  assert.equal((await post([episodes, series], 'old')).status, 200);
  assert.equal((await post([series], 'old')).status, 409);
  assert.equal((await post([series, comments], 'scoped')).status, 202);
  assert.equal((await post([comments, series, series], 'scoped')).status, 200);
  assert.equal((await post([episodes, comments], 'scoped')).status, 409);
  for (const invalid of [null, '', ['series'], 'episode', 'ALL'])
    assert.equal((await post([{ ...item, metadataScope: invalid }])).status, 400);
  assert.equal((await post([{ ...comments, metadataScope: 'episodes' }])).status, 400);
  assert.equal((await post([{ ...episodes, episodeId: '123457' }])).status, 400);
});

test('series-only metadata survives restart and reuses an existing programme without scheduling episodes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metadata-scope-'));
  const db = path.join(root, 'state.sqlite');
  let state = openDownloadState(db);
  t.after(() => { state.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const item = { source: 'hongguo', seriesId: '123456', types: ['metadata'], metadataScope: 'series' };
  const { artifactRecord } = require('./artifact-files');
  const file = path.join(root, '123456_metadata.json');
  fs.writeFileSync(file, JSON.stringify({ kind: 'series', source: item.source, series_id: item.seriesId,
    public: { status: 'available' }, episodes: [{ episode_id: '123457', index: 1 }] }));
  state.registerArtifacts([artifactRecord(root, file, { seriesId: item.seriesId, episodeId: '', index: null, kind: 'metadata' })]);
  const submitted = ['download', 'update'].map(operation =>
    fixtureBackend(state, root).backend.submit({ items: [item], operation }));
  state.close();
  state = openDownloadState(db);
  const { plan } = fixtureBackend(state, root);
  for (const { batchId, operation } of submitted) {
    const job = state.getBatch(batchId);
    plan(state, job, state.listBatchItems(batchId, 1, 0)[0].item,
      { series_id: item.seriesId, episodes: [{ vid: '123457', vid_index: 1 }] });
    const { metadata } = state.seriesTasks(batchId).get(item.seriesId);
    assert.equal(metadata.target, 1);
    assert.equal(metadata.completed, operation === 'download' ? 1 : 0);
    assert.equal(state.getMetadataWork(batchId, item.seriesId, '123457'), undefined);
  }
});

test('verified media is counted for download and excluded from the update target', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collection-media-target-'));
  const state = openDownloadState(':memory:');
  t.after(() => { state.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { backend, plan } = fixtureBackend(state, root);
  const { artifactRecord } = require('./artifact-files');
  const item = { source: 'hongguo', seriesId: '123456', types: ['media'] };
  const vid = '123458';
  const file = path.join(root, 'existing.mp4');
  fs.writeFileSync(file, 'fixture media');
  state.registerArtifacts([artifactRecord(root, file, { seriesId: item.seriesId, episodeId: vid, index: 1, kind: 'media' })]);
  for (const operation of ['download', 'update']) {
    const { batchId } = backend.submit({ operation, items: [item] });
    const job = state.getBatch(batchId);
    const entries = state.listBatchItems(batchId, 1, 0);
    const admission = plan(state, job, entries[0].item,
      { series_id: item.seriesId, episodes: [{ vid, vid_index: 1 }, { vid: '123459', vid_index: 2 }] });
    assert.deepEqual(Array.from(admission.episodes, episode => episode.vid), ['123459']);
    const { media } = state.seriesTasks(batchId).get(item.seriesId);
    assert.equal(media.target, operation === 'download' ? 2 : 1);
    assert.equal(media.completed, operation === 'download' ? 1 : 0);
    assert.ok(fs.statSync(file).isFile());
  }
});

test('only the five discovery paths reach the corresponding read methods', async t => {
  const ok = result => ({ success: true, ...result });
  const request = await fixtureServer(t, {
    search: (_query, options) => ok({ results: [], limit: options.limit }),
    getSeries: input => input.source === 'hema' ? { success: false, code: 'SOURCE_UNSUPPORTED', error: 'disabled' }
      : input.source === 'xifan' ? { success: false, code: 'UPSTREAM_INCOMPLETE_METADATA', error: 'invalid' }
        : ok({ document: input }),
    getEpisode: input => ok({ document: input }),
    listCategories: source => ok({ source, categories: [] }),
    getCategoryPage: (input, page) => ok({ ...input, page, results: [] }),
    getRankings: () => ok({ rankings: [] }),
  });
  const id = '7609630308928867352';
  const ep = '7609630308928867353';
  assert.equal((await request('/v1/series?seriesId=' + id)).data.seriesId, id);
  assert.equal((await request('/v1/episode?seriesId=' + id + '&episodeId=' + ep)).data.episodeId, ep);
  const token = 'v1_AbCdEfGh1234';
  assert.equal((await request('/v1/episode?seriesId=' + id + '&episodeId=' + token)).data.episodeId, token);
  assert.equal((await request('/v1/episode?seriesId=' + id + '&episodeId=v1_bad')).status, 400);
  assert.equal((await request('/v1/categories?source=hongguo&category=real-drama&genre=hero&page=3')).data.page, 3);
  assert.equal((await request('/v1/categories?source=hongguo')).status, 200);
  assert.equal((await request('/v1/categories?source=xifan&category=63-abc&page=2')).data.page, 2);
  assert.equal((await request('/v1/search?q=test')).data.limit, 100);
  assert.equal((await request('/v1/search?q=test&limit=3')).data.limit, 3);
  assert.deepEqual(await request('/v1/series?source=hema&seriesId=hema:123456'),
    { status: 501, data: { code: 'SOURCE_UNSUPPORTED', message: 'disabled' }, location: null });
  assert.deepEqual(await request('/v1/series?source=xifan&seriesId=xifan:test:drama'),
    { status: 502, data: { code: 'UPSTREAM_INCOMPLETE_METADATA', message: 'invalid' }, location: null });
  assert.equal((await request('/v1/rankings')).status, 200);
  for (const route of ['/v1/series/metadata', '/v1/episode/metadata', '/v1/category-page']) {
    assert.equal((await request(route)).status, 404);
  }
});

test('job counters cover every programme independently of the detail page', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const { backend } = fixtureBackend(state, os.tmpdir());
  const request = await fixtureServer(t, backend);
  const id = require('node:crypto').randomUUID();
  const outcomes = ['completed', 'failed', 'partial', 'retry', 'pending', 'skipped'];
  const seriesIds = outcomes.map((_, i) => String(123456 + i));
  const source = 'hongguo';
  const origin = { kind: 'service', type: 'outputs', outputs: ['metadata'], seriesIds,
    typesBySeries: Object.fromEntries(seriesIds.map(series => [series, ['comments']])) };
  state.createBatch({ id, phase: 'settled', operation: 'update', origin },
    seriesIds.map(seriesId => ({ item: { seriesId, source } })));
  for (const [index, series] of seriesIds.entries()) {
    const results = outcomes[index] === 'partial' ? ['completed', 'failed'] : [outcomes[index]];
    const work = results.map((_, i) => ({ source, episodeId: String(234567 + i),
      episode: { vid_index: i + 1 }, parts: ['comments'], refresh: true }));
    state.planOutputs(id, series, { metadataTotal: work.length }, work);
    for (const [i, status] of results.entries())
      state.saveMetadataPart({ batch: id, series, episode: work[i].episodeId, part: 'comments' },
        { status, retryAt: status === 'retry' ? Date.now() + 10000 : 0 });
  }
  const list = await request('/v1/download-jobs');
  const summary = list.data.jobs[0];
  assert.equal(summary.seriesTotal, 6);
  assert.equal(summary.status, 'running');
  assert.equal('items' in summary, false);
  for (const key of ['Completed','Failed','Partial','Running','Pending','Skipped'])
    assert.equal(summary['series' + key], 1, key);
  const detail = await request('/v1/download-jobs/' + id + '?offset=1&limit=3');
  assert.deepEqual(detail.data.items.map(item => item.status), ['failed','partial','running']);
  assert.equal(detail.data.nextOffset, 4);
  assert.equal(detail.data.seriesCompleted, 1);
});

test('task errors aggregate current targets by code, retain the earliest retry and clear on recovery', async t => {
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const { backend } = fixtureBackend(state, os.tmpdir());
  const request = await fixtureServer(t, backend);
  const id = require('node:crypto').randomUUID();
  const series = '123456', source = 'hongguo';
  const origin = { kind: 'service', type: 'outputs', outputs: ['metadata'], seriesIds: [series],
    typesBySeries: { [series]: ['comments'] } };
  state.createBatch({ id, phase: 'settled', operation: 'download', origin }, [{ item: { seriesId: series, source } }]);
  const work = Array.from({ length: 4 }, (_, index) => ({ source, episodeId: String(654321 + index),
    episode: { vid_index: index + 1 }, parts: ['comments'] }));
  state.planOutputs(id, series, { metadataTotal: 4 }, work);
  const save = (i, result) => state.saveMetadataPart({ batch: id, series, episode: work[i].episodeId, part: 'comments' }, result);
  const task = async () => (await request('/v1/download-jobs/' + id)).data.items[0].tasks.comments;
  const retryAt = Date.now() + 60000;
  for (const i of [1, 0]) save(i, { status: 'retry', errorCode: 'UPSTREAM_RATE_LIMITED', error: 'cooldown', retryAt: retryAt + i });
  save(2, { status: 'failed', errorCode: 'INVALID_RESPONSE', error: 'invalid' });
  save(3, { status: 'partial', retryAt: Date.now() + 100 });
  const current = await task();
  assert.equal(current.failed, 1);
  assert.equal(current.status, 'running');
  assert.deepEqual(current.errors, [
    { code: 'UPSTREAM_INVALID_DATA', count: 1, retryAt: null },
    { code: 'UPSTREAM_RATE_LIMITED', count: 2, retryAt: new Date(retryAt).toISOString() },
  ]);
  save(0, { status: 'completed' });
  assert.deepEqual((await task()).errors[1],
    { code: 'UPSTREAM_RATE_LIMITED', count: 1, retryAt: new Date(retryAt + 1).toISOString() });
  // A terminal failure requires a fresh execution before the target can recover.
  assert.equal(state.enqueueMetadata(id, series, [work[2]], { retry: true }), true);
  for (const i of [1, 2, 3]) save(i, { status: 'completed' });
  assert.equal((await task()).errors, undefined);
});
