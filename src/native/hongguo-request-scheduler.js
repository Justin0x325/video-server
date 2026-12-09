// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const { AxiosError, AxiosHeaders, getAdapter } = require('axios');
const { abortError, throwIfAborted, pauseRequestClock, requestContext,
  managedRequestOperation, rememberUpstreamDeferral, RATE_LIMITED } = require('./request-signal');

const MAX_TIMER_MS = 2147483647;
const MINUTE_MS = 60_000;
const BACKOFF_MS = [30000, 60000, 120000, 300000];
const CDN_HOST = /(?:^|\.)(?:qznovelvod|fqnovelvod|douyinvod)\.com$/;

function requestSettings(env = process.env) {
  const rate = String(env.HG_UPSTREAM_REQUESTS_PER_MINUTE ?? '120').trim();
  const ratio = String(env.HG_UPSTREAM_REQUEST_RATIO ?? '3:1').trim();
  const range = /^([1-9]\d{0,3})-([1-9]\d{0,3})$/.exec(rate);
  if (range ? Number(range[1]) > Number(range[2]) : !/^(?:0|[1-9]\d{0,3})$/.test(rate))
    throw new Error('HG_UPSTREAM_REQUESTS_PER_MINUTE 须为 0 至 9999 的整数，或递增的正整数区间（例如 20-40）');
  if (!/^[1-9]\d?:[1-9]\d?$/.test(ratio)) throw new Error('HG_UPSTREAM_REQUEST_RATIO 须为两个 1 至 99 的整数（例如 3:1）');
  return { perMinute: Number(range ? range[2] : rate), ...(range && { minimumPerMinute: Number(range[1]) }),
    weights: ratio.split(':').map(Number) };
}

function requestClass(url, context, inherited) {
  const { hostname, pathname } = url;
  if (context?.operation === 'media' || inherited && CDN_HOST.test(hostname)) {
    return { group: `cdn:${hostname}`, route: 'cdn', media: true };
  }
  const site = /(?:^|\.)hongguoduanju\.com$/.test(hostname);
  if (!site && !/(?:^|\.)(?:fqnovel|snssdk|novelquickapp)\.com$/.test(hostname)) return inherited;
  const route = context?.route || (site ? 'web' : 'app');
  const group = /device_register/.test(pathname) ? 'registration'
    : /commentapi|comment|danmaku|review/.test(pathname) ? 'comments'
      : /video_model|fallback-play-info|^\/player(?:\/|$)/.test(pathname) ? 'playback'
        : /video_detail|^\/detail(?:\/|$)/.test(pathname) ? 'episodes'
          : /search/.test(pathname) ? 'search'
            : context?.operation === 'playback' ? 'playback' : 'catalog';
  return { group, route, commentTraffic: group === 'comments' || !!context?.commentPreview || !!inherited?.commentTraffic };
}

function retryAfterMillis(value, now) {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const milliseconds = Number(raw) * 1000;
    return Number.isSafeInteger(milliseconds) && milliseconds <= 8640000000000000 - now ? milliseconds : null;
  }
  if (!/^[A-Za-z]{3}, .* GMT$/.test(raw)) return null;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function cooldownError(group, until) {
  return Object.assign(new Error(`红果上游限流（${group}），等待至 ${new Date(until).toISOString()}`),
    { code: RATE_LIMITED, group, retryAt: until });
}

function defer(error) {
  rememberUpstreamDeferral(error);
  throw error;
}

function responseOutcome(response) {
  const { status, data } = response;
  if (status >= 300 && status < 400) return { outcome: 'redirect' };
  if (status < 200 || status >= 300) return { outcome: 'http_error' };
  let body = data;
  if (Buffer.isBuffer(body) && body[0] !== 0x1f && body.length <= 8 * 1024 * 1024) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (!body.trim()) return { outcome: 'empty' };
    if (!/^\s*\{/.test(body)) return { outcome: 'success' };
    try { body = JSON.parse(body); } catch (_) { return { outcome: 'invalid_json' }; }
  }
  const value = body?.code ?? body?.Code ?? body?.status_code ?? body?.base_resp?.StatusCode;
  if ((typeof value === 'string' || typeof value === 'number') && /^-?\d{1,12}$/.test(String(value))) {
    return { outcome: Number(value) === 0 ? 'success' : 'business_error', businessCode: Number(value) };
  }
  return { outcome: 'success' };
}

function createRequestScheduler({ state, perMinute, minimumPerMinute, weights, log = console.log, now = Date.now, random = Math.random }) {
  const enabled = perMinute > 0;
  const rateRange = minimumPerMinute < perMinute ? [minimumPerMinute, perMinute] : null;
  const cooldowns = new Map((enabled ? state.listUpstreamCooldowns() : []).map(row => [row.scope, row]));
  const probes = new Set();
  const pending = [];
  let nextAt = 0, turn = 0, timer, closed = false, storageFailure;
  let activeRate = perMinute, rateUntil = 0;

  function write(event, fields) {
    log(`[Upstream] ${JSON.stringify({ timestamp: new Date(now()).toISOString(), event, ...fields })}`);
  }

  function refreshRate(time) {
    if (!rateRange || time < rateUntil) return;
    activeRate = minimumPerMinute + Math.floor(random() * (perMinute - minimumPerMinute + 1));
    rateUntil = time + MINUTE_MS;
    write('request_rate_selected', { requestsPerMinute: activeRate, requestsPerMinuteRange: rateRange });
  }

  function snapshot() {
    refreshRate(now());
    return {
      enabled, requestsPerMinute: activeRate, ratio: weights.join(':'),
      ...(rateRange && { requestsPerMinuteRange: rateRange }),
      waiting: pending.length,
      ...(storageFailure && { error: storageFailure.message }),
      cooldowns: [...cooldowns].map(([group, value]) => ({
        group, retryAt: value.until, probing: probes.has(group), awaitingProbe: value.until <= now(),
      })),
    };
  }

  function persist(group, value) {
    try {
      if (value) state.saveUpstreamCooldown(group, value);
      else state.clearUpstreamCooldown(group);
    } catch (_) {
      // Stop issuing managed requests if a cooldown cannot survive a restart.
      storageFailure = new Error('无法持久化红果上游冷却状态');
      write('cooldown_storage_error', { group });
      throw storageFailure;
    }
  }

  function block(group, response, wasProbe) {
    const previous = cooldowns.get(group);
    const attempts = Math.min(BACKOFF_MS.length, (previous?.attempts || 0) + (response?.status === 429 ? 1 : 0));
    const fromHeader = response?.status === 429
      ? retryAfterMillis(response.headers?.['retry-after'], now()) : null;
    const fallback = BACKOFF_MS[Math.max(0, attempts - 1)];
    const until = Math.max(previous?.until || 0, now() + Math.max(1000, fromHeader ?? fallback));
    const value = { until, attempts };
    cooldowns.set(group, value);
    persist(group, value);
    if (!previous || until > previous.until || wasProbe) write(previous ? 'cooldown_extended' : 'cooldown_started', {
      group, retryAt: until, ...(response && { status: response.status }),
    });
    return until;
  }

  function dispatch() {
    clearTimeout(timer);
    timer = undefined;
    for (const entry of [...pending]) {
      const until = cooldowns.get(entry.group)?.until;
      if (closed || storageFailure) entry.finish(storageFailure || new Error('红果请求调度已停止'));
      else if (until > now()) entry.finish(cooldownError(entry.group, until));
    }
    const eligible = pending.filter(entry => !probes.has(entry.group));
    for (const entry of eligible.filter(item => item.media)) {
      if (!probes.has(entry.group)) grant(entry);
    }
    const api = eligible.filter(item => !item.media);
    if (!api.length) return;
    const time = now();
    const remaining = nextAt - time;
    if (remaining > 0) {
      timer = setTimeout(dispatch, remaining);
      return;
    }
    const general = api.find(item => !item.commentTraffic);
    const comments = api.find(item => item.commentTraffic);
    let entry = general || comments;
    if (general && comments) {
      entry = turn < weights[0] ? general : comments;
      turn = (turn + 1) % (weights[0] + weights[1]);
    } else turn = 0;
    refreshRate(time);
    const interval = Math.ceil(MINUTE_MS / activeRate);
    nextAt = time + interval;
    grant(entry);
    if (api.length > 1) timer = setTimeout(dispatch, interval);
  }

  function grant(entry) {
    const probing = cooldowns.get(entry.group);
    if (probing) {
      probes.add(entry.group);
      write('cooldown_probe', { group: entry.group });
    }
    entry.finish(null, probing);
  }

  function acquire(kind, { signal, cancelToken }) {
    if (!enabled) return Promise.resolve(false);
    const resume = pauseRequestClock();
    return new Promise((resolve, reject) => {
      const entry = { ...kind, finish(error, probing) {
        const index = pending.indexOf(entry);
        if (index !== -1) pending.splice(index, 1);
        signal?.removeEventListener('abort', cancel);
        cancelToken?.unsubscribe(cancel);
        resume();
        if (error) reject(error);
        else resolve(probing);
      } };
      const cancel = () => {
        entry.finish(cancelToken?.reason || abortError(signal));
        dispatch();
      };
      if (signal?.aborted || cancelToken?.reason) {
        cancel();
        return;
      }
      pending.push(entry);
      signal?.addEventListener('abort', cancel, { once: true });
      cancelToken?.subscribe(cancel);
      dispatch();
    });
  }

  async function send(kind, options, operation, { redirect = false } = {}) {
    let probing;
    try { probing = await acquire(kind, options); }
    catch (error) { if (error.code === RATE_LIMITED) defer(error); throw error; }
    const start = now();
    const context = requestContext();
    const labels = { group: kind.group, route: kind.route, method: String(options.method || 'GET').toUpperCase(),
      ...(context?.batchId && { batchId: context.batchId }), ...(context?.taskId && { taskId: context.taskId }) };
    let response, failure;
    try {
      throwIfAborted(options.signal);
      response = await operation();
    }
    catch (error) { failure = error; response = error.response; }
    const status = response?.status;
    const logResult = fields => write('request', { ...labels, durationMs: Math.max(0, now() - start), status: status ?? null, ...fields });
    if (failure) {
      const code = failure.code;
      logResult(status ? responseOutcome(response) : { outcome: 'transport_error',
        ...(typeof code === 'string' && /^[A-Z_\d]{1,40}$/.test(code) && { errorCode: code }) });
    } else if (response?.data?.once && status >= 200 && status < 300 && !redirect) {
      let ended = false;
      response.data.once('end', () => { ended = true; logResult({ outcome: 'success' }); });
      response.data.once('close', () => { if (!ended) logResult({ outcome: 'stream_interrupted' }); });
    } else if (response) logResult(responseOutcome(response));
    try {
      if (enabled && status === 429) {
        response.data?.destroy?.();
        defer(cooldownError(kind.group, block(kind.group, response, probing)));
      }
      if (probing && (status || !options.signal?.aborted)) {
        if (status >= 200 && status < 400) {
          if (cooldowns.get(kind.group) === probing) {
            persist(kind.group, null);
            cooldowns.delete(kind.group);
            write('cooldown_recovered', { group: kind.group, status });
          }
        } else {
          response?.data?.destroy?.();
          defer(cooldownError(kind.group, block(kind.group, response, true)));
        }
      }
    } finally {
      if (probing) probes.delete(kind.group);
      if (enabled) dispatch();
    }
    if (failure) throw failure;
    return response;
  }

  return {
    enabled, snapshot, send,
    reportPlayback: fields => write('playback_source', fields),
    close() { closed = true; dispatch(); },
  };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function installRequestScheduler(axios, scheduler) {
  return axios.interceptors.request.use(config => {
    const active = requestContext();
    if (active?.signal && active.signal !== config.signal) {
      config.signal = config.signal ? AbortSignal.any([config.signal, active.signal]) : active.signal;
    }
    const context = config.hgRoute || config.hgCommentPreview
      ? { ...active, ...(config.hgRoute && { route: config.hgRoute }), commentPreview: config.hgCommentPreview }
      : active;
    let initial;
    try { initial = new URL(axios.getUri(config)); } catch (_) { return config; }
    const kind = requestClass(initial, context);
    if (!kind) return config;
    const adapter = getAdapter(config.adapter || axios.defaults.adapter, config);
    config.adapter = async options => {
      const maxRedirects = options.maxRedirects ?? 21;
      const validate = options.validateStatus;
      let target = initial;
      let hop = options;
      for (let count = 0;; count++) {
        const scope = requestClass(target, context, kind);
        const response = await scheduler.send(scope, hop, () => {
          let request = hop;
          if (scheduler.enabled && !count && options.hgRefreshRequest) {
            const refreshed = options.hgRefreshRequest();
            const refreshedUrl = new URL(refreshed.url);
            if (refreshedUrl.origin !== target.origin || refreshedUrl.pathname !== target.pathname
                || refreshedUrl.username || refreshedUrl.password)
              throw new AxiosError('重新签名后的请求地址无效', 'SECURITY_BLOCKED');
            const headers = new AxiosHeaders(hop.headers);
            headers.set(refreshed.headers);
            headers.delete('Content-Length');
            request = { ...hop, url: refreshedUrl.href, headers, data: refreshed.body };
          }
          return adapter({ ...request, maxRedirects: 0,
            validateStatus: status => (maxRedirects > 0 && REDIRECTS.has(status)) || !validate || validate(status) });
        });
        if (!maxRedirects || !REDIRECTS.has(response.status) || !response.headers.location) {
          if (validate && !validate(response.status)) {
            response.data?.destroy?.();
            throw new AxiosError(`Request failed with status code ${response.status}`,
              AxiosError.ERR_BAD_REQUEST, hop, response.request, response);
          }
          if (response.request?.res) response.request.res.responseUrl = target.href;
          return response;
        }
        response.data?.destroy?.();
        if (count >= maxRedirects) throw new AxiosError('重定向次数过多', 'ERR_FR_TOO_MANY_REDIRECTS');
        const current = new URL(response.request?.res?.responseUrl || target.href);
        const next = new URL(response.headers.location, current);
        if (!/^https?:$/.test(next.protocol) || next.username || next.password
            || target.protocol === 'https:' && next.protocol !== 'https:') throw new AxiosError('重定向地址不安全', 'SECURITY_BLOCKED');
        options.beforeRedirect?.({ protocol: next.protocol, hostname: next.hostname, port: next.port,
          path: next.pathname + next.search }, response, { url: target.href });
        const headers = new AxiosHeaders(hop.headers);
        const asGet = response.status === 303 && !/^(get|head)$/i.test(hop.method)
          || (response.status === 301 || response.status === 302) && /^post$/i.test(hop.method);
        const differentOrigin = next.origin !== target.origin;
        if (differentOrigin && !asGet && hop.data != null)
          throw new AxiosError('跨域重定向无法安全转发请求正文', 'SECURITY_BLOCKED');
        if (differentOrigin) {
          for (const name of Object.keys(headers.toJSON())) {
            if (/^(?:authorization|proxy-authorization|cookie|host|x-)/i.test(name)) headers.delete(name);
          }
        }
        if (asGet) headers.delete(Object.keys(headers.toJSON()).filter(name => /^content-/i.test(name)));
        hop = { ...hop, url: next.href, baseURL: undefined, params: undefined, headers,
          ...(differentOrigin && { auth: undefined }), ...(asGet && { method: 'get', data: undefined }) };
        target = next;
      }
    };
    return config;
  });
}

module.exports = { requestSettings, createRequestScheduler, installRequestScheduler, managedRequestOperation, RATE_LIMITED, MAX_TIMER_MS };
