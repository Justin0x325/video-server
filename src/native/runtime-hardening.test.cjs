const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { safeErrorText } = require('./error-text');
const { localMediaEnv } = require('./child-env');
const { downloadTaskView, downloadSeriesCatalog, isCatalogEpisodeLocked } = require('./download-task-view');
const { createProxyConfig } = require('./proxy-config');

test('diagnostic text removes signed URLs and credentials while retaining local paths', () => {
  const message = safeErrorText('GET https://user:secret@cdn.test/video.m3u8?token=signed Bearer abc failed: /Users/me/video.mp4');
  assert.match(message, /https:\/\/cdn\.test\/\.\.\./);
  assert.match(message, /Bearer \[已隐藏\]/);
  assert.match(message, /\/Users\/me\/video\.mp4/);
  assert.equal(/token=|signed|user:secret/.test(message), false);
});

test('local media children receive no proxy credentials', () => {
  const env = localMediaEnv({
    PATH: '/bin',
    HTTPS_PROXY: 'http://user:secret@proxy.test:8080',
    HG_DOWNLOAD_PROXY_URLS: 'http://user:secret@proxy.test:8080',
    no_proxy: 'localhost',
    KEEP: 'value',
  });
  assert.deepEqual(env, { PATH: '/bin', KEEP: 'value' });
});

test('download task history preserves completed status without checking local files', () => {
  const tasks = [
    { id: 'completed', status: 'completed', savePath: '/same.mp4', hongguoInfo: { vid: 'one' } },
    { id: 'running', status: 'downloading', savePath: '/run.mp4', hongguoInfo: { series_id: '10', vid_index: 2 } },
    { id: 'conflict', status: 'completed', savePath: '/same.mp4', hongguoInfo: { vid: 'two' } },
  ];
  let checks = 0;
  const view = downloadTaskView(tasks, {
    catalog: downloadSeriesCatalog([{ series_id: '10', updatedAt: 1, total: 67,
      episodes: [{ vid_index: 2, locked: true }, { vid_index: 5, locked: true }] }], tasks),
    hasCompleteFile: () => { checks++; return false; },
  });
  assert.equal(view[0].id, 'running');
  assert.equal(view[0].seriesTotal, 67);
  assert.equal(view[0].seriesLocked, 2);
  assert.equal(view[0].episodeLocked, true);
  assert.equal(view.find(task => task.id === 'completed').seriesTotal, undefined);
  assert.equal(view.find(task => task.id === 'completed').status, 'completed');
  assert.equal(view.find(task => task.id === 'conflict').status, 'completed');
  assert.equal(checks, 0);
});

test('an output scope rejects historical paths outside the output before probing those files', () => {
  const root = path.resolve('output');
  const previous = path.resolve('old-output', 'video.mp4');
  const checked = [];
  const source = fs.readFileSync(require.resolve('../../main.js'), 'utf8');
  const code = source.slice(source.indexOf('function pathInside('), source.indexOf('function readDirectoryIdentity('));
  const inside = vm.runInNewContext(code + '\npathInside;', { path, fs: {
    existsSync(file) { checked.push(file); return false; },
  } });
  assert.equal(inside(root, previous), false);
  assert.deepEqual(checked, [root]);
  assert.equal(inside(root, path.join(root, 'video.mp4')), true);
});

test('proxy config snapshots system routing and keeps credentials out of public URLs', () => {
  const config = createProxyConfig({
    env: { HTTPS_PROXY: 'http://user:secret@proxy.test:8443', NO_PROXY: '' },
  });
  assert.equal(config.snapshotUrl('https://hongguoduanju.com'), 'http://user:secret@proxy.test:8443');
  const resolved = config.resolve({
    proxy_enabled: true,
    proxy_mode: 'custom',
    proxy_host: '127.0.0.1',
    proxy_port: '7890',
    proxy_username: 'fixture',
    proxy_password: 'secret',
  });
  assert.equal(config.publicUrl(resolved.url), 'http://127.0.0.1:7890/');
  assert.equal(config.publicUrl('http://proxy.test:8080/?token=secret#fragment'), 'http://proxy.test:8080/');
  assert.deepEqual(config.requestOption(resolved), {
    protocol: 'http',
    host: '127.0.0.1',
    port: 7890,
    auth: { username: 'fixture', password: 'secret' },
  });
});
