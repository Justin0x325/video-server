const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DOWNLOAD_STATE_FILE, openDownloadState } = require('./download-state');
const { readFileIdentity } = require('./file-identity');
const { createRequestScheduler, RATE_LIMITED } = require('./hongguo-request-scheduler');

test('manual metadata refresh applies the configured cadence and shares persistent cooldowns', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-manual-cooldown-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'state'), output = path.join(root, 'downloads');
  fs.mkdirSync(data);
  fs.mkdirSync(output);
  const seriesId = '1234567890123456789', vid = '2234567890123456789';
  const episode = { series_id: seriesId, series_title: '测试剧目', vid, vid_index: 1 };
  const video = path.join(output, `1_${vid}.mp4`);
  fs.writeFileSync(video, Buffer.alloc(128 * 1024));
  // Start with legacy records. A preview can read them without creating the task database.
  fs.writeFileSync(path.join(data, 'data.json'), JSON.stringify({ tasks: [
    { id: 'test-episode', status: 'completed', savePath: video, fileIdentity: readFileIdentity(video), hongguoInfo: episode },
  ] }));
  const database = path.join(data, DOWNLOAD_STATE_FILE);
  const preload = path.join(root, 'preload.cjs');
  const trace = path.join(root, 'trace.jsonl');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const local = require('node:module').createRequire(${JSON.stringify(__filename)});
    const axios = local('axios');
    const origin = 'https://api5-normal-sinfonlineb.fqnovel.com';
    const episode = ${JSON.stringify(episode)};
    axios.defaults.adapter = async config => {
      const name = new URL(config.url).pathname.split('/').at(-1);
      fs.appendFileSync(process.env.HG_TEST_TRACE, JSON.stringify([name, Date.now()]) + '\\n');
      const limited = process.env.HG_TEST_LIMIT === '1' && name === 'comment';
      return { config, status: limited ? 429 : 200, data: {}, headers: limited ? { 'retry-after': '60' } : {} };
    };
    local('./hongguo').fetchEpisodeList = async () => {
      await axios.get(origin + '/novel/player/video_detail');
      return { series_id: episode.series_id, total: 1, episodes: [episode] };
    };
    local('./download-metadata').exportDownloadMetadata = async options => {
      options.check();
      await axios.get(origin + '/novel/commentapi/comment', { hgQueue: 'discussion' });
      await axios.get(origin + '/novel/commentapi/danmaku', { hgQueue: 'discussion' });
      return { complete: true };
    };
  `);
  function run(mode, ...args) {
    return spawnSync(process.execPath, ['--require', preload, require.resolve('./refresh-metadata'),
      `--data-dir=${data}`, `--output-dir=${output}`, `--series-id=${seriesId}`, ...args], {
      encoding: 'utf8', timeout: 12000,
      env: { ...process.env, HG_METADATA_QPS: '10', HG_DISCUSSION_QPS: '10',
        HG_TEST_TRACE: trace, HG_TEST_LIMIT: mode },
    });
  }
  function calls() { return fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)); }
  function cooldowns() {
    const state = openDownloadState(database);
    try { return state.listUpstreamCooldowns(); }
    finally { state.close(); }
  }
  const preview = run('0', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(fs.existsSync(database), false);
  assert.equal(fs.existsSync(trace), false);

  const normal = run('0');
  assert.equal(normal.status, 0, normal.stderr);
  const sent = calls();
  assert.deepEqual(sent.map(([name]) => name), ['video_detail', 'comment', 'danmaku']);
  assert.ok(sent[2][1] - sent[1][1] >= 90, JSON.stringify(sent));

  const limited = run('1');
  assert.equal(limited.status, 1, limited.stderr);
  assert.match(limited.stdout, /限流延期 1 项/);
  const cooldown = cooldowns();
  assert.equal(cooldown.length, 1);
  assert.equal(cooldown[0].scope, 'api:api5-normal-sinfonlineb.fqnovel.com');
  const beforeRetry = calls().length;

  const retry = run('0');
  assert.equal(retry.status, 1, retry.stderr);
  assert.match(retry.stderr, /红果上游限流/);
  assert.deepEqual(calls().slice(beforeRetry).map(([name]) => name), ['video_detail']);
  assert.deepEqual(cooldowns(), cooldown);

  const state = openDownloadState(database);
  const worker = createRequestScheduler({ state, log() {} });
  try {
    await assert.rejects(worker.send({ queue: 'discussion', group: cooldown[0].scope, route: 'app' }, {}, () => assert.fail('cooling request was sent')),
      { code: RATE_LIMITED, retryAt: cooldown[0].until });
  } finally {
    worker.close();
    state.close();
  }
});
