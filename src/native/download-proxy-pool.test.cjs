const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const axios = require('axios');
const { createDownloadProxyPool, currentDownloadProxyId, throwIfDownloadProxyFailed, withoutDownloadProxy } = require('./download-proxy-pool');

function pool(client, urls, now = Date.now, choose = () => 0) {
  return createDownloadProxyPool({ axios: client, env: {
    HG_DOWNLOAD_PROXY_URLS: urls, HG_DOWNLOAD_PROXY_ROTATE_SECONDS: '5',
  }, now, choose });
}

async function localServer(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test('rotation samples another proxy and keeps a running episode on its original route', async t => {
  const episodes = [];
  const client = axios.create();
  const first = await localServer(t, (req, res) => { episodes.push(['A', req.url]); res.end('A'); });
  const second = await localServer(t, (req, res) => { episodes.push(['B', req.url]); res.end('B'); });
  const third = await localServer(t, (req, res) => { episodes.push(['C', req.url]); res.end('C'); });
  const direct = await localServer(t, (_req, res) => { res.end('direct'); });
  let time = 1, randomIndex = 0;
  const routes = pool(client, `${first.url},${second.url},${third.url},${first.url}`, () => time, () => randomIndex);
  const origin = 'http://media.example.invalid';
  let finishLookup, continueEpisode;
  const lookedUp = new Promise(resolve => { finishLookup = resolve; });
  const nextRequest = new Promise(resolve => { continueEpisode = resolve; });
  const running = routes.run(async () => {
    try {
      assert.equal(currentDownloadProxyId(), 1);
      assert.equal((await client.get(`${origin}/source`)).data, 'A');
    } finally { finishLookup(); }
    await nextRequest;
    assert.equal((await client.get(`${origin}/E1.ts`)).data, 'A');
    assert.equal((await client.get(`${origin}/E2.ts`)).data, 'A');
    assert.equal((await client.get(direct.url, { proxy: false })).data, 'direct');
    assert.equal(await withoutDownloadProxy(() => currentDownloadProxyId()), undefined);
  });
  await lookedUp;
  try {
    time += 4999;
    assert.equal(await routes.run(() => currentDownloadProxyId()), 1);
    time++;
    randomIndex = 1;
    assert.equal((await routes.run(() => client.get(`${origin}/next.mp4`))).data, 'C');
  } finally { continueEpisode(); }
  await running;
  assert.deepEqual(episodes, [
    ['A', `${origin}/source`], ['C', `${origin}/next.mp4`], ['A', `${origin}/E1.ts`], ['A', `${origin}/E2.ts`],
  ]);
});

test('CONNECT authentication failure quarantines the proxy, and all failed proxies wait for cooldown', async t => {
  const client = axios.create();
  const first = await localServer(t, (_req, res) => res.writeHead(407).end());
  const second = await localServer(t, (_req, res) => res.writeHead(407).end());
  const connectAuth = [];
  for (const { server } of [first, second]) server.on('connect', (req, socket) => {
    connectAuth.push(req.headers['proxy-authorization']);
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const origin = 'https://media.example.invalid';
  let time = 100;
  const authenticated = first.url.replace('://', '://fake%40user:fake%3Apw@');
  const routes = pool(client, `${authenticated},${second.url}`, () => time);
  await routes.run(async () => {
    const request = client.get(origin, { validateStatus: () => true });
    await assert.rejects(request, { code: 'DOWNLOAD_PROXY_UNAVAILABLE', message: /HTTP 407/, retryAfterMs: 0 });
    assert.throws(throwIfDownloadProxyFailed, { code: 'DOWNLOAD_PROXY_UNAVAILABLE' });
  });
  assert.equal(connectAuth[0], 'Basic ' + Buffer.from('fake@user:fake:pw').toString('base64'));
  await assert.rejects(routes.run(() => client.get(origin)), { code: 'DOWNLOAD_PROXY_UNAVAILABLE', retryAfterMs: 60000 });
  assert.equal(routes.waitMs(), 60000);
  time += 1000;
  await assert.rejects(routes.run(() => client.get(origin)), { code: 'DOWNLOAD_PROXY_UNAVAILABLE', retryAfterMs: 59000 });
  assert.equal(connectAuth.length, 2);
  time += 59000;
  assert.equal(routes.waitMs(), 0);
  assert.equal(await routes.run(() => currentDownloadProxyId()), 1);
});

test('only proxy connection failures change the route and invalid configuration hides credentials', async () => {
  const client = axios.create();
  const env = { HG_DOWNLOAD_PROXY_URLS: 'socks5://fake:secret@localhost:999' };
  assert.equal(createDownloadProxyPool({ axios: client, env: {} }), null);
  assert.throws(() => createDownloadProxyPool({ axios: client, env }), error => !error.message.includes('secret'));
  env.HG_DOWNLOAD_PROXY_URLS = 'http://one.test,http://two.test';
  env.HG_DOWNLOAD_PROXY_ROTATE_SECONDS = '1.5';
  assert.throws(() => createDownloadProxyPool({ axios: client, env }), /正整数秒/);

  const routes = pool(client, env.HG_DOWNLOAD_PROXY_URLS, () => 1);
  const error = code => Object.assign(new Error('adapter failed'), { code });
  await assert.rejects(routes.run(() => client.get('https://media.example.invalid', {
    adapter: async () => { throw error('ERR_CANCELED'); },
  })), { code: 'ERR_CANCELED' });
  assert.equal(routes.run(currentDownloadProxyId), 1);
  await assert.rejects(routes.run(() => client.get('https://media.example.invalid', {
    adapter: async () => { throw error('ECONNREFUSED'); },
  })), { code: 'DOWNLOAD_PROXY_UNAVAILABLE', message: '下载代理连接失败' });
  assert.equal(routes.run(currentDownloadProxyId), 2);
});
