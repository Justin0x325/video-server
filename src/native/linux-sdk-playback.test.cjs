const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { compileFunction } = require('node:vm');
const { resolveSdkPlayback } = require('./linux-sdk-playback');
const { PROXY_ENV_KEYS } = require('./proxy-config');
const requestSignal = require('./request-signal');

async function playbackFixture(t) {
    const data = await fs.mkdtemp(path.join(tmpdir(), 'hg-sdk-policy-test-'));
    t.after(() => fs.rm(data, { recursive: true, force: true }));
    const cache = path.join(data, 'linux-sdk-playback');
    const env = { HG_DOWNLOAD_SERVICE_DATA: data, HG_LINUX_SDK_PLAYBACK: path.join(data, 'helper') };
    const budgets = [], launches = [];
    let proxyId;
    const module = { exports: {} };
    const source = await fs.readFile(require.resolve('./linux-sdk-playback'), 'utf8');
    compileFunction(source, ['require', 'module', 'process'])(name => {
        if (name === './download-proxy-pool') return { currentDownloadProxyId: () => proxyId };
        if (name === './request-signal') return { ...requestSignal, boundedSignal(parent, ms) {
            budgets.push(ms);
            return requestSignal.boundedSignal(parent, ms);
        } };
        if (name === 'node:child_process') return { spawn(_program, _args, options) {
            launches.push(options.env);
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            queueMicrotask(() => {
                child.stdout.emit('data', Buffer.from('{"ok":true,"model":{},"userAgent":"fixture"}'));
                child.emit('close', 0);
            });
            return child;
        } };
        return require(name);
    }, module, { env, platform: 'linux', arch: 'x64' });
    return { env, cache, budgets, launches, setProxy: id => { proxyId = id; },
        resolve: () => module.exports.resolveSdkPlayback('12345678', { contentType: '1004' }) };
}

test('the helper only launches on a direct connection', async t => {
    const f = await playbackFixture(t);
    for (const key of PROXY_ENV_KEYS.filter(key => key.toLowerCase() !== 'no_proxy')) {
        f.env[key] = 'http://proxy.invalid:8080';
        f.env.NO_PROXY = '*';
        assert.equal(await f.resolve(), null, key);
        delete f.env[key];
    }
    f.env.HG_DOWNLOAD_PROXY_URLS = 'http://proxy.invalid:8080';
    assert.equal(await f.resolve(), null);
    delete f.env.HG_DOWNLOAD_PROXY_URLS;
    for (const id of [0, 1]) {
        f.setProxy(id);
        assert.equal(await f.resolve(), null);
    }
    assert.equal(f.launches.length, 0);

    f.setProxy(undefined);
    assert.equal((await f.resolve()).userAgent, 'fixture');
    assert.equal(f.launches.length, 1);
    for (const key of PROXY_ENV_KEYS) assert.equal(f.launches[0][key], undefined, key);
});

test('missing, incomplete and ready SDK caches get the appropriate helper deadline', async t => {
    const f = await playbackFixture(t);
    await f.resolve();
    const config = path.join(f.cache, 'sdk-app-config.encoded');
    const image = await fs.open(path.join(f.cache, 'libmetasec_ml.so'), 'w');
    try { await image.truncate(4501136); } finally { await image.close(); }
    await fs.writeFile(config, Buffer.alloc(304));
    const device = path.join(f.cache, 'device.json');
    await fs.writeFile(device, 'null');
    await f.resolve();
    await fs.writeFile(device, JSON.stringify({ params: { aid: '8662', device_id: '12', iid: '34' } }));
    await f.resolve();
    await fs.truncate(config, 0);
    await f.resolve();
    assert.deepEqual(f.budgets, [240000, 240000, 18000, 240000]);
});

test('Linux helper validates the response and stops an in-flight process on timeout', {
    skip: process.platform !== 'linux' || process.arch !== 'x64',
    timeout: 5000,
}, async t => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hg-sdk-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const executable = path.join(directory, 'helper');
    const keys = [...PROXY_ENV_KEYS, 'HG_DOWNLOAD_PROXY_URLS', 'HG_LINUX_SDK_PLAYBACK', 'HG_DOWNLOAD_SERVICE_DATA'];
    const previous = keys.map(key => [key, process.env[key]]);
    t.after(() => {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    for (const key of keys) delete process.env[key];
    process.env.HG_LINUX_SDK_PLAYBACK = executable;
    process.env.HG_DOWNLOAD_SERVICE_DATA = directory;

    await fs.writeFile(executable, `#!${process.execPath}
        const fs = require('node:fs');
        const path = require('node:path');
        const [, , , vid, , cache, , contentType] = process.argv;
        if (vid === '12345678') {
            console.log(JSON.stringify({ ok: true, model: { contentType }, userAgent: 'fixture' }));
        } else if (vid === '12345679') {
            console.log('invalid');
        } else {
            fs.writeFileSync(path.join(cache, 'started'), String(process.pid));
            setInterval(() => {}, 1000);
        }
    `, { mode: 0o700 });

    assert.deepEqual(await resolveSdkPlayback('12345678', { contentType: '1001' }),
        { model: { contentType: '1001' }, userAgent: 'fixture' });
    await assert.rejects(resolveSdkPlayback('12345679', { contentType: '1004' }), { code: 'INVALID_RESPONSE' });

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, t.signal]);
    const pending = assert.rejects(resolveSdkPlayback('12345680', { contentType: '1004', signal }), { code: 'ETIMEDOUT' });
    const started = path.join(directory, 'linux-sdk-playback', 'started');
    let childPid;
    while (!childPid) {
        childPid = await fs.readFile(started, 'utf8').catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (!childPid) await delay(10, undefined, { signal });
    }
    assert.equal(await resolveSdkPlayback('12345678', { contentType: '1004' }), null);
    controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
    await pending;
    assert.throws(() => process.kill(Number(childPid), 0), { code: 'ESRCH' });
});
