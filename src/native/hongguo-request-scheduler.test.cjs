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
const { boundedSignal } = require('./request-signal');

const app = 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/player/v1';
const oldApp = 'https://reading.snssdk.com/novel/player/multi_video_model/preload/v1';
const comments = 'https://api5-normal-sinfonlineb.fqnovel.com/novel/commentapi/comment/list/12345678/v1/';
const web = 'https://hongguoduanju.com/api/search/result';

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

test('shared quota gives both queues a turn and consumes one slot per HTTP redirect', async t => {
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
    request(web, { batchId: 'second' }),
    request(comments, { taskId: 'metadata-1', operation: 'metadata' }),
  ];
  await turn();
  for (let slot = 0; slot < 5; slot++) {
    t.mock.timers.tick(2000);
    await turn();
  }
  await Promise.all(pending);
  assert.deepEqual(sent.map(([url]) => url), [app, app, app, web, comments, 'https://hongguoduanju.com/api/search/redirected']);
  assert.deepEqual(sent.map(([, at]) => at), [10000, 12000, 14000, 16000, 18000, 20000]);
  assert.equal(records.length, 6);
  assert.equal(records[1].batchId, 'first');
  assert.equal(records[2].batchId, 'second');
  assert.equal(records[3].outcome, 'redirect');
  assert.equal(records[4].taskId, 'metadata-1');
  assert.equal(records[1].durationMs, 0, 'queue time does not count as network duration');
});

test('429 survives SQLite reopen, covers different playback routes and admits only one probe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const directory = mkdtempSync(join(tmpdir(), 'hg-rate-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'state.sqlite');
  let state = openDownloadState(file);
  let sent = 0;
  let result = harness(t, state, async config => {
    sent++;
    return httpResult(config, 429, { 'retry-after': '60' });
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

  state = openDownloadState(file);
  let finishProbe;
  const probe = new Promise(resolve => { finishProbe = resolve; });
  result = harness(t, state, async config => {
    sent++;
    if (config.url === oldApp) await probe;
    return httpResult(config);
  });
  t.after(() => { result.scheduler.close(); state.close(); });
  await assert.rejects(request(oldApp, 'app'), { code: RATE_LIMITED, retryAt: 70000 });
  assert.equal(sent, 1);
  await result.client.get(comments);
  assert.equal(sent, 2, 'a different class can still send');
  t.mock.timers.tick(60000);
  const recovering = request(oldApp, 'app');
  const concurrent = request(app, 'openhongguo');
  await turn();
  t.mock.timers.tick(2000);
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
  t.mock.timers.tick(2000);
  await wanted;
  assert.deepEqual(sent, [app, web]);
  assert.equal(records.length, 2);
});
