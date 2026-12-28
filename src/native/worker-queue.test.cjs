// SPDX-License-Identifier: GPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

// Exercise the normal Worker and HTTP routes with the upstream stopped at playback resolution.
test('worker shares an in-flight episode, reuses its directory and creates a fresh attempt after failure', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-worker-queue-'));
  const token = randomUUID();
  const seriesId = '7609630308928867352';
  const child = spawn(process.execPath, ['-e', `
    const provider = require('./src/native/hongguo');
    const gate = new Promise(resolve => process.once('message', resolve));
    provider.fetchEpisodeList = async series_id => {
      process.send('directory');
      return { series_id, series_title: 'fixture', total: 1,
        episodes: [{ vid: '7609630308928867353', vid_index: 1, series_id }] };
    };
    provider.fetchPlayUrlSingle = async () => {
      process.send('playback');
      await gate;
      throw Object.assign(new Error('fixture refused playback'), { retryable: false, code: 'FILE_CONFLICT' });
    };
    require('./main');
  `], {
    cwd: path.resolve(__dirname, '../..'), windowsHide: true, stdio: ['pipe','pipe','pipe','ipc'],
    env: { ...process.env, HG_DOWNLOAD_SERVICE_TOKEN: token, HG_DOWNLOAD_SERVICE_PORT: '0',
      HG_DOWNLOAD_SERVICE_DATA: root, HG_DOWNLOAD_SERVICE_OUTPUT: path.join(root, 'files'), HG_DOWNLOAD_RANK_WORKER: '1',
      HG_DOWNLOAD_PROXY_URLS: '' },
  });
  const exit = once(child, 'exit');
  const calls = [];
  let port, db;
  child.on('message', event => calls.push(event));
  child.stdout.on('data', chunk => { port ||= /\[Download Service\] (\d+)/.exec(String(chunk))?.[1]; });
  child.stderr.resume();
  t.after(async () => {
    db?.close();
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    await exit;
    clearTimeout(timer);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const until = async (predicate, label) => {
    const deadline = Date.now() + 10000;
    while (!await predicate()) {
      assert.equal(child.exitCode, null, 'worker exited');
      assert.ok(Date.now() < deadline, label + ' (' + calls.join(',') + ')');
      await sleep(30);
    }
  };
  await until(() => port, 'start worker');
  db = new DatabaseSync(path.join(root, 'download-state.sqlite'), { readOnly: true });
  db.exec('PRAGMA busy_timeout=3000');
  const request = async (route, body) => {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/' + route, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      signal: AbortSignal.timeout(3000),
    });
    assert.ok(response.ok, String(response.status));
    return response.json();
  };
  const submit = op => request(op + '-jobs', { items: [{ source: 'hongguo', seriesId, types: ['media'] }] });
  const rows = () => db.prepare("SELECT execution_id,status FROM collection_work_items WHERE data_type='media' ORDER BY rowid").all();
  const first = await submit('download');
  await until(() => calls.includes('playback'), 'first playback');
  assert.equal((await request('health')).queue.running, 1);
  await submit('download');
  await submit('update');
  await until(() => rows().length === 3, 'shared work');
  assert.equal(new Set(rows().map(row => row.execution_id)).size, 1);
  await until(() => calls.filter(value => value === 'directory').length === 2, 'download directory reuse');
  child.send('release');
  await until(() => rows().every(row => row.status === 'failed'), 'shared failure');
  assert.equal((await request('download-jobs/' + first.batchId)).status, 'failed');
  await submit('download');
  await until(() => rows().length === 4 && rows()[3].status === 'failed', 'fresh execution');
  assert.notEqual(rows()[0].execution_id, rows()[3].execution_id);
  await until(() => calls.filter(value => value === 'playback').length === 2, 'second playback');
  assert.deepEqual(calls, ['directory', 'playback', 'directory', 'playback']);
});
