// SPDX-License-Identifier: GPL-3.0-only
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { timingSafeEqual } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { normalizeDownloadQuality } = require('./download-quality');
const { selectionSource } = require('./selection-model.mjs');
const { withAbort } = require('./request-signal');

const MAX_CATALOG_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / 30);

function downloadServiceOptions(env, appData) {
  const token = env.HG_DOWNLOAD_SERVICE_TOKEN;
  const port = Number(env.HG_DOWNLOAD_SERVICE_PORT ?? 8787);
  const dataDir = env.HG_DOWNLOAD_SERVICE_DATA || path.join(appData, 'hongguo-download-service');
  const root = env.HG_DOWNLOAD_SERVICE_OUTPUT || path.join(dataDir, 'downloads');
  if (!token || !/^[!-~]+$/.test(token)) throw new Error('请设置 HG_DOWNLOAD_SERVICE_TOKEN');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('下载服务端口无效');
  if (!path.isAbsolute(dataDir) || !path.isAbsolute(root)) throw new Error('服务资料和下载目录必须是绝对路径');
  return { token, port, dataDir, root, rankDownloadMode: env.HG_DOWNLOAD_RANK_WORKER === '1' };
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 4096) {
      req.resume();
      throw new RequestError(413, '请求体过大');
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RequestError(400, '请求体必须是有效的 JSON'); }
}

function sourceOf(source = 'hongguo') {
  if (!['hongguo', 'xifan', 'hema'].includes(source)) throw new RequestError(400, '来源须为 hongguo、xifan 或 hema');
  return source;
}

function seriesRequest(source, seriesId) {
  source = sourceOf(source);
  if (selectionSource(seriesId) !== source || (source === 'hongguo' && seriesId.length < 6))
    throw new RequestError(400, '请提交与来源匹配的整剧 ID 字符串');
  return { source, seriesId };
}

function submissionOptions(body, key) {
  if (key !== undefined && !/^[!-~]{1,128}$/.test(key)) throw new RequestError(400, 'Idempotency-Key 无效');
  let quality;
  try { quality = normalizeDownloadQuality(body?.quality); }
  catch (error) { throw new RequestError(400, error.message); }
  return { quality, key };
}

function readInteger(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RequestError(400, `${name} 超出整数范围`);
  return value;
}

function queryInteger(params, name, fallback, bounds) {
  const value = params.get(name);
  if (value === null) return fallback;
  return readInteger(/^\d+$/.test(value) ? Number(value) : NaN, name, bounds);
}

function categoryLimits(body) {
  const maxPages = body?.maxPages === undefined ? null : readInteger(body.maxPages, 'maxPages', { max: MAX_CATALOG_PAGE });
  const maxSeries = body?.maxSeries === undefined ? null : readInteger(body.maxSeries, 'maxSeries');
  if (maxPages === null && maxSeries === null) throw new RequestError(400, '请至少提供 maxPages 或 maxSeries');
  return { maxPages, maxSeries };
}

function categoryRequest(source, category, genre = '') {
  source = sourceOf(source);
  const pattern = source === 'xifan' ? /^\d+-[a-f0-9]+$/
    : source === 'hema' ? /^\d{1,30}(?:-\d{1,30}){0,15}$/ : /^[a-z][a-z0-9-]*$/;
  if (typeof category !== 'string' || category.length > 400 || !pattern.test(category))
    throw new RequestError(400, '请使用分类接口返回的分类编号');
  if (typeof genre !== 'string' || !/^[a-z0-9-]{0,400}$/.test(genre) || (genre && source !== 'hongguo'))
    throw new RequestError(400, '题材编号无效');
  return { source, category, genre };
}

function searchOptions(params) {
  const source = sourceOf(params.get('source') ?? undefined);
  const page = queryInteger(params, 'page', 1, { max: 50 });
  const channel = params.get('channel') ?? (source === 'hongguo' ? 'web' : source);
  if (!(source === 'hongguo' ? ['app', 'web'] : [source]).includes(channel))
    throw new RequestError(400, '搜索通道无效');
  let cursor;
  if (page > 1 && channel === 'app') {
    const value = params.get('cursor');
    try { if (value?.length <= 4096) cursor = JSON.parse(value); } catch {}
    if (typeof cursor?.search_id !== 'string' || typeof cursor?.passback !== 'string'
      || (cursor.next_offset !== null && (!Number.isSafeInteger(cursor.next_offset) || cursor.next_offset < 0))
      || (!cursor.search_id && !cursor.passback && cursor.next_offset === null))
      throw new RequestError(400, '请传入上一页返回的 App 搜索游标');
    cursor = { search_id: cursor.search_id, passback: cursor.passback, next_offset: cursor.next_offset };
  }
  return { source, page, channel, cursor };
}

async function sendFile(res, root, task) {
  if (!task?.fileIdentity) throw new RequestError(404, '已完成分集文件不可用');
  let handle;
  try {
    const file = await fs.realpath(task.savePath);
    const relative = path.relative(await fs.realpath(root), file);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
      throw new RequestError(404, '已完成分集文件不可用');
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const { dev, ino, size, isFile } = await handle.stat({ bigint: true }).then(stat =>
      ({ dev: stat.dev, ino: stat.ino, size: stat.size, isFile: stat.isFile() }));
    const identity = task.fileIdentity;
    if (!isFile || String(dev) !== identity.dev || String(ino) !== identity.ino || String(size) !== identity.size)
      throw new RequestError(404, '已完成分集文件不可用');
    res.writeHead(200, {
      'Content-Type': 'video/mp4', 'Content-Length': String(size), 'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename="episode.mp4"; filename*=UTF-8''${encodeURIComponent(path.basename(file)).replace(/'/g, '%27')}`,
    });
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw new RequestError(404, '已完成分集文件不可用');
    throw error;
  } finally {
    await handle?.close();
  }
}

async function startDownloadService({ token, port, root, interactiveTimeout = 35000 }, backend) {
  const expected = Buffer.from('Bearer ' + token);
  async function lookup(res, operation) {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    const timer = setTimeout(() => controller.abort(new DOMException('Upstream lookup timed out', 'TimeoutError')), interactiveTimeout);
    res.once('close', disconnect);
    try {
      const result = await withAbort(operation(controller.signal), controller.signal);
      if (!res.destroyed) return json(res, result.success ? 200 : result.invalid ? 400 : 502, result);
    } catch (error) {
      if (res.destroyed) return;
      if (controller.signal.reason?.name !== 'TimeoutError') throw error;
      return json(res, 503, { success: false, code: 'UPSTREAM_REQUEST_TIMEOUT', error: '上游查询等待超时，请稍后重试' });
    } finally {
      clearTimeout(timer);
      res.off('close', disconnect);
    }
  }
  const server = http.createServer({ requestTimeout: 30000 }, async (req, res) => {
    const received = Buffer.from(req.headers.authorization || '');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return json(res, 401, { error: '下载服务鉴权失败' }, { 'WWW-Authenticate': 'Bearer' });
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        const health = backend.health();
        return json(res, health.success ? 200 : 503, health);
      }
      if (req.method === 'GET' && url.pathname === '/v1/search') {
        const keyword = (url.searchParams.get('q') || '').trim();
        if (!keyword || Array.from(keyword).length > 120) throw new RequestError(400, '搜索词须为 1 至 120 字');
        const options = searchOptions(url.searchParams);
        return await lookup(res, signal => backend.search(keyword, options, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/series') {
        const request = seriesRequest(url.searchParams.get('source') ?? undefined, url.searchParams.get('seriesId'));
        return await lookup(res, signal => backend.getSeries(request, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/categories') {
        const source = sourceOf(url.searchParams.get('source') ?? undefined);
        return await lookup(res, signal => backend.listCategories(source, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/category-page') {
        const category = categoryRequest(url.searchParams.get('source') ?? undefined, url.searchParams.get('category'), url.searchParams.get('genre') ?? '');
        const page = queryInteger(url.searchParams, 'page', 1, { max: MAX_CATALOG_PAGE });
        return await lookup(res, signal => backend.getCategoryPage(category, page, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/download-jobs') {
        const before = queryInteger(url.searchParams, 'before', undefined);
        const limit = queryInteger(url.searchParams, 'limit', 20, { max: 100 });
        return json(res, 200, backend.listJobs({ before, limit }));
      }
      if (req.method === 'POST' && ['/v1/download-jobs', '/v1/category-download-jobs'].includes(url.pathname)) {
        const body = await readJson(req);
        const options = submissionOptions(body, req.headers['idempotency-key']);
        const result = url.pathname === '/v1/download-jobs' ? backend.submit({ ...seriesRequest(body?.source, body?.seriesId), ...options })
          : backend.submitCategory({ ...categoryRequest(body?.source, body?.category, body?.genre), ...categoryLimits(body), ...options,
            startPage: body?.startPage === undefined ? 1 : readInteger(body.startPage, 'startPage', { max: MAX_CATALOG_PAGE }) });
        if (result.invalid) throw new RequestError(400, result.error);
        if (result.conflict) throw new RequestError(409, '该 Idempotency-Key 已用于其他下载请求');
        return json(res, result.reused ? 200 : 202, result, { Location: '/v1/download-jobs/' + result.id });
      }
      const route = /^\/v1\/download-jobs\/([a-f0-9-]{36}|[a-f0-9]{64})(?:\/(retry|continue|pause|resume|cancel|check-update|apply-update|series|files\/([a-z0-9_-]{1,80})))?$/.exec(url.pathname);
      if (route) {
        const [, id, action, fileId] = route;
        if (!backend.hasJob(id)) throw new RequestError(404, '下载批次不存在');
        if (req.method === 'GET' && !action) {
          const offset = queryInteger(url.searchParams, 'offset', 0, { min: 0 });
          const limit = queryInteger(url.searchParams, 'limit', undefined, { max: 1000 });
          return json(res, 200, backend.getJob(id, { offset, limit }));
        }
        if (req.method === 'GET' && action === 'series') {
          const offset = queryInteger(url.searchParams, 'offset', 0, { min: 0 });
          const limit = queryInteger(url.searchParams, 'limit', 20, { max: 100 });
          return json(res, 200, backend.getJobSeries(id, { offset, limit }));
        }
        if (req.method === 'POST' && action && action !== 'series' && !fileId) {
          let result;
          if (action === 'retry') result = await backend.retry(id);
          else if (action === 'continue') {
            const body = await readJson(req);
            result = backend.continueCategory(id, { ...categoryLimits(body), round: readInteger(body?.round, 'round', { min: 2 }) });
          } else if (action === 'check-update') result = backend.checkUpdate(id);
          else if (action === 'apply-update') {
            const { previewId } = await readJson(req) || {};
            if (typeof previewId !== 'string' || !/^[a-f0-9-]{36}$/.test(previewId)) throw new RequestError(400, '核对 ID 无效');
            result = backend.applyUpdate(id, previewId);
          } else result = backend.control(id, action);
          if (!result.success) throw new RequestError(409, result.error);
          return json(res, result.reused ? 200 : 202, result, { Location: '/v1/download-jobs/' + id });
        }
        if (req.method === 'GET' && fileId) return await sendFile(res, root, backend.getFile(id, fileId));
      }
      throw new RequestError(404, '接口不存在');
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const status = error instanceof RequestError ? error.status : 500;
      json(res, status, { error: status === 500 ? '下载服务暂时无法完成请求' : error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => { server.off('error', reject); resolve(); });
  });
  return server;
}

module.exports = { downloadServiceOptions, startDownloadService };
