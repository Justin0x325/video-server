// SPDX-License-Identifier: GPL-3.0-only
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomInt } = require('node:crypto');
const { getAdapter } = require('axios');

const context = new AsyncLocalStorage();
const proxyConnectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
]);

function configuredProxies(value) {
  const values = String(value || '').split(',').map(value => value.trim()).filter(Boolean);
  const routes = new Map();
  for (const [index, value] of values.entries()) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
          url.pathname !== '/' || url.search || url.hash || url.password && !url.username) throw new Error();
      const protocol = url.protocol.slice(0, -1);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const port = Number(url.port) || (protocol === 'https' ? 443 : 80);
      const username = decodeURIComponent(url.username);
      const password = decodeURIComponent(url.password);
      const key = JSON.stringify([protocol, host, port, username, password]);
      if (!routes.has(key)) routes.set(key, { id: index + 1, retryAt: 0, proxy: {
        protocol, host, port, ...(username ? { auth: { username, password } } : {}),
      } });
    } catch {
      throw new Error(`下载代理列表第 ${index + 1} 项无效，需要 HTTP 或 HTTPS 代理地址`);
    }
  }
  return [...routes.values()];
}

function proxyFailure(message, retryAfterMs = 0) {
  return Object.assign(new Error(message), { code: 'DOWNLOAD_PROXY_UNAVAILABLE', retryAfterMs });
}

function currentDownloadProxyId() {
  const scope = context.getStore();
  // Zero identifies a pool attempt waiting for a route. Undefined is outside the pool.
  return scope ? scope.route?.id ?? 0 : undefined;
}

function throwIfDownloadProxyFailed() {
  const failure = context.getStore()?.failure;
  if (failure) throw failure;
}

function withoutDownloadProxy(operation) {
  return context.exit(operation);
}

function createDownloadProxyPool({ axios, env = process.env, now = Date.now, choose = randomInt } = {}) {
  const routes = configuredProxies(env.HG_DOWNLOAD_PROXY_URLS);
  if (!routes.length) return null;
  const interval = Number(env.HG_DOWNLOAD_PROXY_ROTATE_SECONDS || 300) * 1000;
  if (!Number.isSafeInteger(interval) || interval < 1000 || interval % 1000) {
    throw new Error('HG_DOWNLOAD_PROXY_ROTATE_SECONDS 必须是正整数秒');
  }
  const cooldown = 60_000;
  let active;
  let rotateAt = 0;

  function waitMs(time = now()) {
    return Math.max(0, Math.min(...routes.map(route => route.retryAt)) - time);
  }

  function run(operation) {
    const time = now();
    if (!active || active.retryAt > time || time >= rotateAt) {
      const available = routes.filter(route => route.retryAt <= time);
      const alternatives = available.filter(route => route !== active);
      active = alternatives.length ? alternatives[choose(alternatives.length)] : available[0];
      rotateAt = time + interval;
    }
    const scope = active ? { route: active } : { failure: proxyFailure('下载代理均在冷却，等待重试', waitMs(time)) };
    return context.run(scope, operation);
  }

  function fail(scope, message) {
    if (!scope.failure) {
      const time = now();
      if (scope.route.retryAt <= time) scope.route.retryAt = time + cooldown;
      if (active === scope.route) rotateAt = 0;
      scope.failure = proxyFailure(message, waitMs(time));
    }
    return scope.failure;
  }

  axios.interceptors.request.use(config => {
    const scope = context.getStore();
    // Custom sources and other explicit direct connections keep their own network policy.
    if (!scope || config.proxy === false) return config;
    throwIfDownloadProxyFailed();
    const adapter = getAdapter(config.adapter || axios.defaults.adapter, config);
    config.proxy = scope.route.proxy;
    config.adapter = async options => {
      let response;
      try {
        response = await adapter(options);
      } catch (error) {
        if (error.response?.status === 407) {
          error.response.data?.destroy?.();
          throw fail(scope, '下载代理认证失败（HTTP 407）');
        }
        if (!options.signal?.aborted && !options.cancelToken?.reason && proxyConnectionErrors.has(error.code)) {
          throw fail(scope, '下载代理连接失败');
        }
        throw error;
      }
      if (response.status === 407) {
        response.data?.destroy?.();
        throw fail(scope, '下载代理认证失败（HTTP 407）');
      }
      return response;
    };
    return config;
  });

  return { run, waitMs };
}

module.exports = { createDownloadProxyPool, currentDownloadProxyId, throwIfDownloadProxyFailed, withoutDownloadProxy };
