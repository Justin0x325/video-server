const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function loadNative({ axios = {}, appFetch, openhongguoFetch, linuxSdk, timers, sourceOrder = ['app', 'web', 'openhongguo'] } = {}) {
    require('./source-order').setSourceOrder(sourceOrder);
    const modules = new Map();
    let requestSignal;
    if (timers) {
        requestSignal = { exports: {} };
        new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', fs.readFileSync(path.join(__dirname, 'request-signal.js'), 'utf8'))(
            require, requestSignal, requestSignal.exports, timers.setTimeout, timers.clearTimeout);
    }
    function local(name) {
        if (name === 'axios') return axios;
        if (name === './app-source' && appFetch) return {
            fetchAppPlayUrl: appFetch,
            parseSdkPlayModel: require('./app-source').parseSdkPlayModel,
        };
        if (name === './linux-sdk-playback' && linuxSdk) return {
            isSdkPlaybackEnabled: () => true, SDK_COLD_TIMEOUT_MS: require('./linux-sdk-playback').SDK_COLD_TIMEOUT_MS,
            resolveSdkPlayback: linuxSdk,
        };
        if (name === './openhongguo-source') return {
            fetchPlayUrlSingle: openhongguoFetch || (async () => { throw new Error('fixture openhongguo unavailable'); }),
        };
        if (name === './request-signal' && requestSignal) return requestSignal.exports;
        if (!name.startsWith('.')) return require(name);
        const file = require.resolve(path.join(__dirname, name));
        if (!['hongguo.js', 'app-source.js', 'playback-device.js'].includes(path.basename(file))) return require(file);
        if (!modules.has(file)) {
            const module = { exports: {} };
            modules.set(file, module);
            const extra = path.basename(file) === 'hongguo.js' ? '\nmodule.exports.cachedRequest = cachedRequest;' : '';
            new Function('require', 'module', 'exports', 'console', fs.readFileSync(file, 'utf8') + extra)(
                local, module, module.exports, { warn() {} });
        }
        return modules.get(file).exports;
    }
    return local('./hongguo');
}

const info = name => ({ url: `https://qznovelvod.com/${name}.mp4`, vid: '11', source: 'app' });
const turn = () => new Promise(resolve => setImmediate(resolve));
module.exports = { deferred, loadNative, info, turn };
