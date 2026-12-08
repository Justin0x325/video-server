const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { resolveSdkPlayback } = require('./linux-sdk-playback');

test('Linux helper validates the response and stops an in-flight process on timeout', {
    skip: process.platform !== 'linux' || process.arch !== 'x64',
    timeout: 5000,
}, async t => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'hg-sdk-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const executable = path.join(directory, 'helper');
    const previous = { sdk: process.env.HG_LINUX_SDK_PLAYBACK, data: process.env.HG_DOWNLOAD_SERVICE_DATA };
    t.after(() => {
        for (const [key, value] of [['HG_LINUX_SDK_PLAYBACK', previous.sdk], ['HG_DOWNLOAD_SERVICE_DATA', previous.data]]) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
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
