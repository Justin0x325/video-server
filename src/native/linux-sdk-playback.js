// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const { spawn } = require('node:child_process');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PROXY_ENV_KEYS } = require('./proxy-config');
const { currentDownloadProxyId } = require('./download-proxy-pool');
const { abortError, throwIfAborted } = require('./request-signal');

const SDK_TIMEOUT_MS = 18000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const HELPER_ENV_KEYS = [...PROXY_ENV_KEYS, 'HOME', 'LANG', 'LC_ALL',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'];
let active = false;

function isSdkPlaybackEnabled() {
    return process.platform === 'linux' && process.arch === 'x64'
        && path.isAbsolute(process.env.HG_LINUX_SDK_PLAYBACK || '')
        && path.isAbsolute(process.env.HG_DOWNLOAD_SERVICE_DATA || '')
        && currentDownloadProxyId() === undefined;
}

function sdkError(code, message) {
    return Object.assign(new Error(message), { code });
}

function runHelper(executable, args, temp, signal) {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
        // PyInstaller onefile launches a second process. Stop the whole group.
        const env = Object.fromEntries(HELPER_ENV_KEYS.filter(key => Object.hasOwn(process.env, key))
            .map(key => [key, process.env[key]]));
        env.TMPDIR = temp;
        const child = spawn(executable, args, { detached: true, env, stdio: ['ignore', 'pipe', 'ignore'] });
        const chunks = [];
        let size = 0;
        let failure;

        function stop(error) {
            failure ??= error;
            if (!child.pid) return;
            try { process.kill(-child.pid, 'SIGKILL'); }
            catch (killError) { if (killError.code !== 'ESRCH') child.kill('SIGKILL'); }
        }
        const abort = () => stop(abortError(signal));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();

        child.stdout.on('data', chunk => {
            if (failure) return;
            size += chunk.length;
            if (size > MAX_OUTPUT_BYTES) {
                stop(sdkError('INVALID_RESPONSE', 'Linux SDK 响应超过大小限制'));
                return;
            }
            chunks.push(chunk);
        });
        child.once('error', () => {
            failure ??= sdkError('SDK_SPAWN_FAILED', 'Linux SDK 程序启动失败');
        });
        child.once('close', code => {
            signal?.removeEventListener('abort', abort);
            if (failure) return reject(failure);
            if (code !== 0) return reject(sdkError('SDK_HELPER_FAILED', 'Linux SDK 程序未返回播放模型'));
            try {
                const { ok, model, userAgent } = JSON.parse(Buffer.concat(chunks));
                if (ok === true && model && typeof model === 'object' && !Array.isArray(model)
                    && typeof userAgent === 'string' && userAgent.trim()
                    && userAgent.length <= 512 && !/[\x00-\x1f\x7f]/.test(userAgent)) {
                    return resolve({ model, userAgent });
                }
            } catch { /* Helpers can emit invalid or incomplete JSON. */ }
            reject(sdkError('INVALID_RESPONSE', 'Linux SDK 响应格式无效'));
        });
    });
}

async function resolveSdkPlayback(vid, { contentType, signal }) {
    throwIfAborted(signal);
    if (!isSdkPlaybackEnabled() || active || !/^[1-9]\d{7,23}$/.test(vid)) return null;
    active = true;
    let temp;
    try {
        const cache = path.join(process.env.HG_DOWNLOAD_SERVICE_DATA, 'linux-sdk-playback');
        await mkdir(cache, { recursive: true, mode: 0o700 });
        temp = await mkdtemp(path.join(tmpdir(), 'hg-linux-sdk-'));
        return await runHelper(process.env.HG_LINUX_SDK_PLAYBACK, [
            '--video', vid, '--cache', cache, '--content-type', contentType,
        ], temp, signal);
    } finally {
        if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
        active = false;
    }
}

module.exports = { isSdkPlaybackEnabled, resolveSdkPlayback, SDK_TIMEOUT_MS };
