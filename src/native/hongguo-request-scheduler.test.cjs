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

test('four independent queues pace attempts and redirects, while search and catalog bypass them', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  const sent = [];
  const { client, records, scheduler } = harness(t, state, async config => {
    sent.push([new URL(config.url).pathname, Date.now()]);
    return config.url.endsWith('/redirect') ? httpResult(config, 302, { location: '/segment' }) : httpResult(config);
  }, { qps: { direct: 1, hls: 4, metadata: 2, discussion: 0.5 } });
  t.after(() => { scheduler.close(); state.close(); });
  const go = (operation, name, extra) => managedRequestOperation({ operation }, () =>
    client.get('https://media.example/' + name, extra));
  const direct = go('media', 'direct-file', { hgQueue: 'direct' });
  const hls = go('media', 'redirect', { hgQueue: 'hls' });
  const meta = go('metadata', 'detail', { hgQueue: 'metadata' });
  const chat = go('metadata', 'discussion', { hgQueue: 'discussion' });
  await Promise.all([direct, meta, chat]);
  const waiting = [go('media', 'retry', { hgQueue: 'direct' }), go('metadata', 'base', { hgQueue: 'metadata' }),
    go('metadata', 'next-page', { hgQueue: 'discussion' })];
  const excluded = [['search', 'search'], ['catalog', 'category'], ['episodes', 'directory'], ['playback', 'playback'],
    ['playback', 'registration'], ['metadata', 'dns'], ['metadata', 'validate']];
  await Promise.all(excluded.map(([operation, name]) => go(operation, name)));
  const initialPaths = ['direct-file', 'redirect', 'detail', 'discussion', ...excluded.map(([, name]) => name)];
  assert.deepEqual(sent, initialPaths.map(name => ['/' + name, 10000]));
  await turn();
  for (const ms of [250, 250, 500, 1000]) { t.mock.timers.tick(ms); await turn(); }
  await Promise.all([hls, ...waiting]);
  assert.deepEqual(sent.slice(initialPaths.length), [['/segment', 10250], ['/base', 10500], ['/retry', 11000], ['/next-page', 12000]]);
  assert.deepEqual(records.map(row => row.queue), ['direct', 'hls', 'metadata', 'discussion', 'hls', 'metadata', 'direct', 'discussion']);
  assert.equal(records[1].outcome, 'redirect');
  assert.equal(records.at(-1).durationMs, 0);
  assert.deepEqual(Object.keys(scheduler.snapshot().queues), ['direct', 'hls', 'metadata', 'discussion']);
});

test('different providers share a quota for the same type of wire request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  const sent = [];
  const { client, scheduler } = harness(t, state, async config => {
    sent.push([config.hgQueue, new URL(config.url).hostname, Date.now()]);
    return httpResult(config);
  }, { qps: { direct: 10, hls: 10, metadata: 10, discussion: 10 } });
  t.after(() => { scheduler.close(); state.close(); });
  const hosts = ['hongguoduanju.com', 'xifan.example', 'hema.example', 'reelshort.com', 'dramabox.com', 'custom.example'];
  const calls = [];
  for (const queue of ['direct', 'hls', 'metadata']) {
    calls.push(...hosts.map(host => managedRequestOperation({ operation: 'search' },
      () => client.get(`https://${host}/fixture`, { hgQueue: queue }))));
  }
  await turn();
  for (let i = 1; i < hosts.length; i++) { t.mock.timers.tick(100); await turn(); }
  await Promise.all(calls);
  for (const queue of ['direct', 'hls', 'metadata']) {
    assert.deepEqual(sent.filter(([part]) => part === queue), hosts.map((host, i) => [queue, host, 10000 + i * 100]));
  }
});

test('queue QPS is independently configurable', () => {
  assert.deepEqual(requestSettings({ HG_MEDIA_HLS_QPS: '12', HG_METADATA_QPS: '0.25' }).qps,
    { direct: 1, hls: 12, metadata: 0.25, discussion: 0.5 });
  for (const invalid of ['', '0', '-0.1', '1001', 'NaN'])
    assert.throws(() => requestSettings({ HG_DISCUSSION_QPS: invalid }), /HG_DISCUSSION_QPS/);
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
  }, requestSettings({ HG_DISCUSSION_QPS: String(1 / 60) }));
  t.after(() => { scheduler.close(); state.close(); });
  await client.get(app, { hgQueue: 'discussion' });
  const vid = '12345678', seriesId = '12345679';
  const pending = [
    managedRequestOperation({ operation: 'metadata' }, () => fetchEpisodeComments({ vid, seriesId, transport: client.post })),
    managedRequestOperation({ operation: 'metadata' }, () => requestWindow({ vid, bookId: seriesId, start: 0,
      duration: 1000, transport: client.post })),
  ];
  await turn();
  assert.equal(scheduler.snapshot().queues.discussion.waiting, 2);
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

test('429 survives SQLite reopen, isolates CDN hosts and admits only one probe', async t => {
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

  const request = (url, queue = 'direct') => result.client.get(url, { hgQueue: queue });
  const firstHost = 'https://media.example/first';
  const otherHost = 'https://other.example/first';
  await assert.rejects(request(firstHost), { code: RATE_LIMITED, group: 'cdn:media.example', retryAt: 70000 });
  assert.equal(result.records[0].status, 429);
  assert.equal(result.records[1].event, 'cooldown_started');
  result.scheduler.close();
  state.close();
  state = openDownloadState(file);

  let finishProbe;
  const probe = new Promise(resolve => { finishProbe = resolve; });
  result = harness(t, state, async config => {
    sent++;
    if (config.url === firstHost) await probe;
    return httpResult(config);
  });
  await assert.rejects(request('https://media.example/another', 'hls'), { code: RATE_LIMITED, retryAt: 70000 });
  await request(otherHost);
  assert.equal(sent, 2, 'another host can send on the same queue');
  t.mock.timers.tick(60000);
  const recovering = request(firstHost);
  const concurrent = request('https://media.example/next', 'hls');
  await turn();
  assert.equal(sent, 3, 'other queue must also wait for the same host probe');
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

  await client.get(app, { hgQueue: 'direct' });
  const controller = new AbortController();
  const cancelled = assert.rejects(client.get(oldApp, { signal: controller.signal, hgQueue: 'direct' }), { code: 'ERR_CANCELED' });
  const wanted = client.get(web, { hgQueue: 'direct' });
  await turn();
  controller.abort();
  await cancelled;
  t.mock.timers.tick(1000);
  await wanted;
  assert.deepEqual(sent, [app, web]);
  assert.equal(records.length, 2);
});

test('App playback keeps its signed upstream path outside the direct transfer queue', async t => {
  const now = 1800000000000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  t.mock.method(require('./playback-device'), 'getPlaybackDevice', async () => ({
    device_id: '1234567890123456', iid: '1234567890123457', cdid: 'fixture',
  }));
  const { fetchAppPlayUrl } = require('./app-source');
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, qps: requestSettings({ HG_MEDIA_DIRECT_QPS: String(1 / 60) }).qps, log() {} });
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
  await axios.get(web, { hgQueue: 'direct' });
  const playback = managedRequestOperation({ operation: 'playback' }, () => fetchAppPlayUrl('12345678', { quality: '1080p' }));
  await turn();
  assert.equal(scheduler.snapshot().queues.direct.waiting, 0);
  assert.equal((await playback).source, 'app');
  assert.deepEqual(observed, [[now / 1000, now / 1000]]);
});

test('shared metadata waiters receive the same cooldown after the initiating caller disconnects', async t => {
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, log() {} });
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
  const pending = new Map();
  const browse = signal => managedRequestOperation({ operation: 'metadata', signal },
    () => joinSharedRequest(pending, 'same-series', () => axios.get(detail, { hgQueue: 'metadata' })));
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
  await client.get(app, { hgQueue: 'direct' });

  const pending = new Map();
  const lookup = () => managedRequestOperation({ operation: 'playback' }, async () => {
    const before = requestTime();
    await joinSharedRequest(pending, 'same-title', () => client.get(web, { hgQueue: 'direct' }));
    return requestTime() - before;
  });

  const first = lookup();
  await turn();
  t.mock.timers.tick(100);
  const second = lookup();
  await turn();
  assert.equal(requests, 0);
  t.mock.timers.tick(900);
  await turn();
  assert.equal(requests, 1);
  t.mock.timers.tick(300);
  finish();
  assert.deepEqual(await Promise.all([first, second]), [300, 300]);
});

test('HLS obtains admission for the playlist and each segment and finishes each body in order', async t => {
  const { remuxHls } = require('./hls-media');
  const { resolveFfmpeg } = require('./media-inspection');
  const { spawnSync } = require('node:child_process');
  const fs = require('node:fs/promises');
  const { Readable } = require('node:stream');
  const ffmpeg = resolveFfmpeg('ffmpeg');
  const root = await fs.mkdtemp(join(tmpdir(), 'hg-hls-scheduler-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  if (!ffmpeg) return t.skip('FFmpeg is unavailable');
  const manifest = join(root, 'input.m3u8');
  const generated = spawnSync(ffmpeg, ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10',
    '-t', '3', '-threads', '1', '-c:v', 'libx264', '-g', '10', '-f', 'hls', '-hls_time', '1', manifest]);
  assert.equal(generated.status, 0, generated.stderr?.toString());
  const expected = ['input.m3u8', ...(await fs.readFile(manifest, 'utf8')).split('\n').filter(line => line.endsWith('.ts'))];
  assert.equal(expected.length, 4);
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, qps: requestSettings({ HG_MEDIA_HLS_QPS: '100' }).qps, log() {} });
  const ownAdapter = axios.defaults.adapter;
  const interceptor = installRequestScheduler(axios, scheduler);
  t.after(() => { axios.interceptors.request.eject(interceptor); axios.defaults.adapter = ownAdapter; scheduler.close(); state.close(); });
  const trace = [];
  axios.defaults.adapter = async config => {
    const name = new URL(config.url).pathname.slice(1);
    const data = await fs.readFile(join(root, name));
    trace.push('start:' + name);
    const stream = Readable.from((async function* () {
      await turn();
      yield data;
      trace.push('end:' + name);
    })());
    return httpResult(config, 200, { 'content-length': String(data.length) }, stream);
  };
  const logs = [];
  const originalSend = scheduler.send;
  scheduler.send = (...args) => {
    logs.push(args[0].queue);
    return originalSend(...args);
  };
  const output = join(root, 'result.mp4');
  await remuxHls({ url: 'https://media.example/input.m3u8', ffmpeg, output });
  assert.deepEqual(trace, expected.flatMap(name => ['start:' + name, 'end:' + name]));
  assert.deepEqual(logs, expected.map(() => 'hls'));
  assert.ok((await fs.stat(output)).size > 0);
});

test('provider detail transports opt into Metadata only to obtain delivered data', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  const scheduler = createRequestScheduler({ state, qps: requestSettings({ HG_METADATA_QPS: '100' }).qps, log() {} });
  const restore = axios.defaults.adapter;
  const id = installRequestScheduler(axios, scheduler);
  t.after(() => { axios.interceptors.request.eject(id); axios.defaults.adapter = restore; scheduler.close(); state.close(); });
  const customId = 'b6e000aa-0000-4000-8000-000000000001';
  t.mock.method(require('../store'), 'getSettings', () => ({
    custom_sources: [{ id: customId, enabled: true, name: 'Fixture', url: 'https://custom.example/vod' }],
  }));
  const sources = [
    ['xifan', 'xifan:jiuzhou:253'], ['hema', 'hema:253'], ['reelshort', 'reelshort:253:fixture'],
    ['dramabox', 'dramabox:1234567'], ['custom-source', `custom:${customId}:253`],
  ];
  const attempts = [];
  const adapter = async config => {
    attempts.push(config.hgQueue);
    return httpResult(config, 200, {}, '{}');
  };
  const replace = axios.interceptors.request.use(config => { config.adapter = adapter; return config; });
  t.after(() => axios.interceptors.request.eject(replace));
  await Promise.allSettled(sources.map(([module, id]) => managedRequestOperation({ operation: 'metadata' },
    () => require('./' + module).fetchEpisodeList(id))));
  assert.deepEqual(attempts, sources.map(() => undefined));
  attempts.length = 0;
  const limited = Promise.allSettled(sources.map(([module, id]) =>
    require('./' + module).fetchEpisodeList(id, { metadata: true })));
  await turn();
  assert.deepEqual(attempts, ['metadata']);
  for (let i = 1; i < sources.length; i++) { t.mock.timers.tick(10); await turn(); }
  await limited;
  assert.deepEqual(attempts, sources.map(() => 'metadata'));
});

test('a failed wire attempt and its retry are both admitted for the same resource type', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const state = openDownloadState(':memory:');
  const calls = new Map();
  const sent = [];
  const qps = { direct: 1, hls: 4, metadata: 2, discussion: 0.5 };
  const { client, scheduler, records } = harness(t, state, async config => {
    const count = (calls.get(config.url) || 0) + 1;
    calls.set(config.url, count);
    sent.push([config.hgQueue, Date.now()]);
    return httpResult(config, config.hgQueue && count === 1 ? 503 : 200);
  }, { qps });
  t.after(() => { scheduler.close(); state.close(); });

  const retries = Object.keys(qps).map(async queue => {
    const request = () => client.get('https://upstream.example/' + queue, { hgQueue: queue });
    return managedRequestOperation({ operation: 'metadata' }, async () => {
      await assert.rejects(request(), error => error.response?.status === 503);
      return request();
    });
  });
  await turn();
  await managedRequestOperation({ operation: 'media' }, () => client.get('https://upstream.example/resolve-playback'));
  assert.deepEqual(sent, [...Object.keys(qps).map(queue => [queue, 10000]), [undefined, 10000]]);
  for (const delay of [250, 250, 500, 1000]) {
    t.mock.timers.tick(delay);
    await turn();
  }
  await Promise.all(retries);
  assert.deepEqual(sent.slice(5), [['hls', 10250], ['metadata', 10500], ['direct', 11000], ['discussion', 12000]]);
  assert.equal(records.length, 8);
});
