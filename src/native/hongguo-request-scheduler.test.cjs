const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: turn } = require('node:timers/promises');
const { test } = require('node:test');
const axios = require('axios');
const { openDownloadState } = require('./download-state');
const { requestSettings, createRequestScheduler, installRequestScheduler, managedRequestOperation, RATE_LIMITED }
  = require('./hongguo-request-scheduler');
const { boundedSignal, joinSharedRequest, requestTime } = require('./request-signal');
const { fetchEpisodeComments, requestWindow } = require('./danmaku');

const app = 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1';
const oldApp = 'https://reading.snssdk.com/novel/player/multi_video_model/preload/v1';
const comments = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/12345678/v1/';
const web = 'https://hongguoduanju.com/api/search/result';
const detail = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_detail/v1/';

function httpResult(config, status = 200, headers = {}, data = { code: 0 }) {
  return { status, headers, data, config };
}

function harness(t, state, adapter, options = requestSettings({})) {
  const records = [];
  const client = axios.create({ adapter });
  const scheduler = createRequestScheduler({ state, ...options, log: line => records.push(JSON.parse(line.slice('[Upstream] '.length))) });
  installRequestScheduler(client, scheduler);
  return { client, scheduler, records };
}

test('shared quota sends basic metadata with general requests and keeps comments in their own queue', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const sent = [];
  const { client, records, scheduler } = harness(t, state, async config => {
    sent.push([config.url, Date.now()]);
    if (config.url === web) return httpResult(config, 302, { location: '/api/search/redirected' });
    return httpResult(config);
  });
  t.after(() => scheduler.close());
  const request = (url, fields) => managedRequestOperation(fields, async () => {
    const budget = boundedSignal(undefined, 500);
    try { return await client.get(url, { signal: budget.signal }); }
    finally { budget.dispose(); }
  });

  await request(app, { batchId: 'first' });
  const pending = [
    request(app, { taskId: 'episode-1', batchId: 'first' }),
    request(app, { taskId: 'episode-2', batchId: 'second' }),
    request(detail, { taskId: 'basic-1', operation: 'metadata' }),
    request(web, { batchId: 'second' }),
    request(comments, { taskId: 'metadata-1', operation: 'metadata' }),
  ];
  await turn();
  for (let slot = 0; slot < 6; slot++) {
    t.mock.timers.tick(500);
    await turn();
  }
  await Promise.all(pending);
  assert.deepEqual(sent.map(([url]) => url), [app, app, app, detail, comments, web, 'https://hongguoduanju.com/api/search/redirected']);
  assert.deepEqual(sent.map(([, at]) => at), [10000, 10500, 11000, 11500, 12000, 12500, 13000]);
  assert.equal(records.length, 7);
  assert.equal(records[1].batchId, 'first');
  assert.equal(records[2].batchId, 'second');
  assert.equal(records[3].taskId, 'basic-1');
  assert.equal(records[4].taskId, 'metadata-1');
  assert.equal(records[5].outcome, 'redirect');
  assert.equal(records[1].durationMs, 0, 'queue time does not count as network duration');
});

test('an optional rate range draws a new quota each minute and paces requests within it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const setting = rate => requestSettings({ HG_UPSTREAM_REQUESTS_PER_MINUTE: rate });
  assert.deepEqual(setting('20-40'), { minimumPerMinute: 20, perMinute: 40, weights: [3, 1] });
  for (const invalid of ['40-20', '0-40', '20-10000']) assert.throws(() => setting(invalid), /HG_UPSTREAM_REQUESTS_PER_MINUTE/);
  const state = openDownloadState(':memory:');
  const draws = [0, 0.9999];
  const sent = [];
  const { client, records, scheduler } = harness(t, state, async config => {
    sent.push(Date.now());
    return httpResult(config);
  }, { ...setting('20-40'), random: () => draws.shift() });
  t.after(() => { scheduler.close(); state.close(); });
  await client.get(app);
  assert.equal(scheduler.snapshot().requestsPerMinute, 20);
  assert.deepEqual(scheduler.snapshot().requestsPerMinuteRange, [20, 40]);
  const waiting = Array.from({ length: 21 }, () => client.get(app));
  await turn();
  for (let slot = 0; slot < 20; slot++) {
    t.mock.timers.tick(3000);
    await turn();
  }
  assert.deepEqual(sent, Array.from({ length: 21 }, (_, index) => 10000 + index * 3000));
  assert.equal(scheduler.snapshot().requestsPerMinute, 40);
  t.mock.timers.tick(1499);
  await turn();
  assert.equal(sent.length, 21);
  t.mock.timers.tick(1);
  await Promise.all(waiting);
  assert.equal(sent.at(-1), 71500);
  assert.deepEqual(records.filter(row => row.event === 'request_rate_selected').map(row => row.requestsPerMinute), [20, 40]);
});

test('episode comments and danmaku sign with the clock at dispatch after waiting for a slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const state = openDownloadState(':memory:');
  const sent = [];
  const { client, scheduler } = harness(t, state, async config => {
    if (config.data) {
      const url = new URL(config.url);
      sent.push([JSON.parse(config.data).comment_type, Date.now(), Number(url.searchParams.get('_rticket')),
        Number(config.headers.get('X-Khronos'))]);
    }
    return httpResult(config, 200, {}, { code: 0, data: { data_list: [], common_list_info: { has_more: false } } });
  }, requestSettings({ HG_UPSTREAM_REQUESTS_PER_MINUTE: '1' }));
  t.after(() => { scheduler.close(); state.close(); });
  await client.get(app);
  const vid = '12345678', seriesId = '12345679';
  const pending = [
    managedRequestOperation({ operation: 'metadata' }, () => fetchEpisodeComments({ vid, seriesId, transport: client.post })),
    managedRequestOperation({ operation: 'metadata' }, () => requestWindow({ vid, bookId: seriesId, start: 0,
      duration: 1000, transport: client.post })),
  ];
  await turn();
  assert.equal(scheduler.snapshot().waiting, 2);
  assert.deepEqual(sent, []);
  for (let slot = 0; slot < 2; slot++) {
    t.mock.timers.tick(60_000);
    await turn();
  }
  await Promise.all(pending);
  assert.deepEqual(sent, [
    [4, 1_700_000_060_000, 1_700_000_060_000, 1_700_000_060],
    [20, 1_700_000_120_000, 1_700_000_120_000, 1_700_000_120],
  ]);
});

test('429 survives SQLite reopen, covers different playback routes and admits only one probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const directory = mkdtempSync(join(tmpdir(), 'hg-rate-test-'));
  const file = join(directory, 'state.sqlite');
  let state = openDownloadState(file);
  let sent = 0;
  let result = harness(t, state, async config => {
    sent++;
    return httpResult(config, 429, { 'retry-after': '60' });
  });
  t.after(() => {
    result.scheduler.close();
    state?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const request = (url, label) => managedRequestOperation({ operation: 'playback' }, async () => {
    try { return await result.client.get(url, { hgRoute: label }); }
    catch (_) { return { url: null }; } // Exercise adapters that convert upstream errors into a failed result.
  });
  await assert.rejects(request(app, 'openhongguo'), { code: RATE_LIMITED, group: 'playback', retryAt: 70000 });
  assert.equal(result.records[0].status, 429);
  assert.equal(result.records[1].event, 'cooldown_started');
  result.scheduler.close();
  state.close();
  state = null;

  state = openDownloadState(file);
  let finishProbe;
  const probe = new Promise(resolve => { finishProbe = resolve; });
  result = harness(t, state, async config => {
    sent++;
    if (config.url === oldApp) await probe;
    return httpResult(config);
  });
  await assert.rejects(request(oldApp, 'app'), { code: RATE_LIMITED, retryAt: 70000 });
  assert.equal(sent, 1);
  await result.client.get(comments);
  assert.equal(sent, 2, 'a different class can still send');
  t.mock.timers.tick(60000);
  const recovering = request(oldApp, 'app');
  const concurrent = request(app, 'openhongguo');
  await turn();
  t.mock.timers.tick(500);
  await turn();
  assert.equal(sent, 3, 'second playback call must wait for the probe');
  finishProbe();
  await Promise.all([recovering, concurrent]);
  assert.equal(sent, 4);
  assert.deepEqual(state.listUpstreamCooldowns(), []);
  assert.deepEqual(result.records.map(row => row.event),
    ['request', 'cooldown_probe', 'request', 'cooldown_recovered', 'request']);
});

test('a cancelled waiter never reaches the adapter or takes a quota slot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  t.after(() => state.close());
  const sent = [];
  const { client, scheduler, records } = harness(t, state, async config => {
    sent.push(config.url);
    return httpResult(config);
  });
  t.after(() => scheduler.close());

  await client.get(app);
  const controller = new AbortController();
  const cancelled = assert.rejects(client.get(oldApp, { signal: controller.signal }), { code: 'ERR_CANCELED' });
  const wanted = client.get(web);
  await turn();
  controller.abort();
  await cancelled;
  t.mock.timers.tick(500);
  await wanted;
  assert.deepEqual(sent, [app, web]);
  assert.equal(records.length, 2);
});

test('App playback refreshes signed headers after a minute in the queue', async t => {
  const now = 1800000000000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  t.mock.method(require('./playback-device'), 'getPlaybackDevice', async () => ({
    device_id: '1234567890123456', iid: '1234567890123457', cdid: 'fixture',
  }));
  const { fetchAppPlayUrl } = require('./app-source');
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, perMinute: 1, weights: [3, 1], log() {} });
  const adapter = axios.defaults.adapter;
  const interceptor = installRequestScheduler(axios, scheduler);
  t.after(() => { axios.interceptors.request.eject(interceptor); axios.defaults.adapter = adapter; scheduler.close(); state.close(); });
  const observed = [];
  axios.defaults.adapter = async config => {
    const signatureTime = Number(config.headers.get('x-khronos'));
    if (signatureTime) observed.push([signatureTime, Date.now() / 1000]);
    const model = { video_id: 'synthetic', video_duration: 90, video_list: { variant: {
      codec_type: 'h264', vwidth: 1080, vheight: 1920, main_url: 'https://qznovelvod.com/synthetic.mp4',
      encrypt_info: { encrypt: false },
    } } };
    return httpResult(config, 200, {}, JSON.stringify({ code: 0, data: { 12345678: { video_model: model } } }));
  };
  await axios.get(web);
  const playback = managedRequestOperation({ operation: 'playback' }, () => fetchAppPlayUrl('12345678', { quality: '1080p' }));
  await turn();
  assert.equal(scheduler.snapshot().waiting, 1);
  t.mock.timers.tick(60000);
  assert.equal((await playback).source, 'app');
  assert.deepEqual(observed, [[now / 1000 + 60, now / 1000 + 60]]);
});

test('shared catalog waiters receive the same cooldown after the initiating caller disconnects', async t => {
  const { browseList } = require('./catalog');
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, perMinute: 30, weights: [3, 1], log() {} });
  const adapter = axios.defaults.adapter;
  const interceptor = installRequestScheduler(axios, scheduler);
  t.after(() => { axios.interceptors.request.eject(interceptor); axios.defaults.adapter = adapter; scheduler.close(); state.close(); });
  let finish, actualSignal, requests = 0;
  axios.defaults.adapter = config => new Promise(resolve => {
    requests++;
    actualSignal = config.signal;
    finish = () => resolve(httpResult(config, 429, { 'retry-after': '60' }));
  });
  const controller = new AbortController();
  const browse = signal => managedRequestOperation({ operation: 'catalog', signal }, () => browseList({ category: 'real-drama' }));
  const cancelled = assert.rejects(browse(controller.signal), { code: 'ERR_CANCELED' });
  const waiting = [browse(), browse()];
  const cooldowns = Promise.allSettled(waiting);
  await turn();
  controller.abort();
  await cancelled;
  assert.equal(requests, 1);
  assert.equal(actualSignal.aborted, false);
  finish();
  const [first, second] = await cooldowns;
  assert.equal(first.reason.code, RATE_LIMITED);
  assert.equal(first.reason.retryAt, second.reason.retryAt);
  assert.equal(first.reason, second.reason);
});

test('shared queue time pauses both callers but time spent on the wire counts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  let finish, requests = 0;
  const { client, scheduler } = harness(t, state, async config => {
    if (config.url === app) return httpResult(config);
    requests++;
    return new Promise(resolve => { finish = () => resolve(httpResult(config)); });
  });
  t.after(() => { scheduler.close(); state.close(); });
  await client.get(app);

  const pending = new Map();
  const lookup = () => managedRequestOperation({ operation: 'search' }, async () => {
    const before = requestTime();
    await joinSharedRequest(pending, 'same-title', () => client.get(web));
    return requestTime() - before;
  });

  const first = lookup();
  await turn();
  t.mock.timers.tick(100);
  const second = lookup();
  await turn();
  assert.equal(requests, 0);
  t.mock.timers.tick(400);
  await turn();
  assert.equal(requests, 1);
  t.mock.timers.tick(300);
  finish();
  assert.deepEqual(await Promise.all([first, second]), [300, 300]);
});
