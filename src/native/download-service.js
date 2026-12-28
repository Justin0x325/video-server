// SPDX-License-Identifier: GPL-3.0-only
const { isPlayerId } = require('./hongguo-episode-id');
const http = require('node:http');
const path = require('node:path');
const { timingSafeEqual } = require('node:crypto');
const { TYPES } = require('./collection-state');
const { selectionSource } = require('./selection-model.mjs');
const { withAbort } = require('./request-signal');

const HONGGUO_CATEGORIES = new Set(['real-drama', 'comic-drama', 'ai-drama']);
const MAX_CATALOG_PAGE = Math.floor(Number.MAX_SAFE_INTEGER / 30);
const MAX_DOWNLOAD_BODY = 256 * 1024;
const MAX_BATCH_SERIES = 500;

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
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

const errorCodes = {
  400: 'INVALID_REQUEST', 401: 'UNAUTHORIZED', 404: 'NOT_FOUND', 409: 'CONFLICT',
  413: 'REQUEST_TOO_LARGE', 429: 'UPSTREAM_RATE_LIMITED', 500: 'INTERNAL_ERROR', 502: 'UPSTREAM_ERROR', 503: 'SERVICE_UNAVAILABLE',
};
function failure(res, status, message, code, headers) {
  return json(res, status, { code: code || errorCodes[status], message: message || '请求处理失败' }, headers);
}

async function readJson(req, limit = 4096) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) {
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

function batchRequest(body) {
  if (!body || Object.keys(body).some(key => key !== 'items') || !Array.isArray(body.items) || !body.items.length)
    throw new RequestError(400, '请提交非空 items 数组');
  if (body.items.length > MAX_BATCH_SERIES) throw new RequestError(400, '每批最多提交 500 个剧目');
  const items = new Map();
  for (const item of body.items) {
    if (!item || typeof item.source !== 'string' || Object.keys(item).some(key => !['source','seriesId','types','metadataScope'].includes(key)))
      throw new RequestError(400, '每项须提供 source、seriesId 和 types');
    const { source, seriesId } = seriesRequest(item.source, item.seriesId);
    if (!Array.isArray(item.types) || !item.types.length || item.types.some(type => !TYPES.includes(type)))
      throw new RequestError(400, 'types 须指定 media、metadata、comments 或 danmaku');
    if (item.metadataScope !== undefined &&
        (!item.types.includes('metadata') || !['series', 'episodes', 'both'].includes(item.metadataScope)))
      throw new RequestError(400, 'metadataScope 仅适用于 metadata，可选 series、episodes 或 both');
    const key = source + '/' + seriesId;
    const previous = items.get(key);
    const types = TYPES.filter(type => previous?.types.includes(type) || item.types.includes(type));
    const merged = { source, seriesId, types };
    // Omit the default scope so existing idempotency keys keep the same request hash.
    const scopes = [previous, item].filter(entry => entry?.types.includes('metadata'))
      .map(entry => entry.metadataScope ?? 'both');
    if (scopes.length && scopes[0] !== 'both' && scopes.every(scope => scope === scopes[0]))
      merged.metadataScope = scopes[0];
    items.set(key, merged);
  }
  return [...items.values()];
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

function publicCategoryRequest(params) {
  const source = sourceOf(params.get('source') ?? undefined);
  const category = params.get('category');
  const genre = params.get('genre') ?? '';
  if (source === 'hongguo' && category !== null && !HONGGUO_CATEGORIES.has(category))
    throw new RequestError(400, '红果分类须为 real-drama、comic-drama 或 ai-drama');
  if (category === null && !genre) return { source };
  if (source === 'hongguo') return categoryRequest(source, category, genre);
  if (category !== null && genre) throw new RequestError(400, '请指定一个分类编号');
  return categoryRequest(source, category ?? genre);

}

function episodeRequest(params) {
  const series = seriesRequest(params.get('source') ?? undefined, params.get('seriesId'));
  const episodeId = params.get('episodeId');
  const tail = episodeId?.slice(series.seriesId.length + 1);
  const valid = series.source === 'hongguo' ? isPlayerId(episodeId)
    : episodeId?.startsWith(series.seriesId + ':') &&
      (series.source === 'hema' ? /^\d{1,30}$/.test(tail) : /^[a-zA-Z0-9_-]{1,200}$/.test(tail));
  if (!valid) throw new RequestError(400, '请提供与剧目匹配的分集 ID');
  return { ...series, episodeId };
}

function searchOptions(params) {
  const source = sourceOf(params.get('source') ?? undefined);
  if (['page', 'cursor', 'channel'].some(name => params.has(name)))
    throw new RequestError(400, '搜索请使用 limit 指定返回的剧目数');
  return { source, limit: queryInteger(params, 'limit', 100, { max: 100 }) };
}

async function startDownloadService({ token, port, interactiveTimeout = 35000 }, backend) {
  const expected = Buffer.from('Bearer ' + token);
  async function lookup(res, operation, unwrap = false) {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    const timer = setTimeout(() => controller.abort(new DOMException('Upstream lookup timed out', 'TimeoutError')), interactiveTimeout);
    res.once('close', disconnect);
    try {
      const result = await withAbort(operation(controller.signal), controller.signal);
      if (res.destroyed) return;
      if (result.success) return json(res, 200, unwrap ? result.document : result);
      const status = result.invalid ? 400 : result.notFound ? 404 : result.retryAt ? 429 : result.code === 'SOURCE_UNSUPPORTED' ? 501 : 502;
      return failure(res, status, result.error, result.code, result.retryAt
        ? { 'Retry-After': Math.max(1, Math.ceil((result.retryAt - Date.now()) / 1000)) } : undefined);
    } catch (error) {
      if (res.destroyed) return;
      if (controller.signal.reason?.name !== 'TimeoutError') throw error;
      return failure(res, 503, '上游查询等待超时，请稍后重试', 'UPSTREAM_REQUEST_TIMEOUT');
    } finally {
      clearTimeout(timer);
      res.off('close', disconnect);
    }
  }
  const server = http.createServer({ requestTimeout: 30000 }, async (req, res) => {
    const received = Buffer.from(req.headers.authorization || '');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return failure(res, 401, '下载服务鉴权失败', undefined, { 'WWW-Authenticate': 'Bearer' });
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.origin !== 'http://localhost' || url.hash || new Set(url.searchParams.keys()).size !== url.searchParams.size)
        throw new RequestError(400, '请求路径或查询参数无效');
      if (req.method === 'POST' && url.pathname === '/internal/artifacts/delete') {
        const body = await readJson(req);
        const request = seriesRequest(body?.source ?? selectionSource(body?.seriesId), body?.seriesId);
        const episodeId = body?.episodeId ?? '';
        if (typeof episodeId !== 'string') throw new RequestError(400, '分集 ID 无效');
        if (episodeId) episodeRequest(new URLSearchParams({ ...request, episodeId }));
        if (!['media', 'metadata', 'comments', 'danmaku'].includes(body?.type) || (body.type !== 'metadata' && !episodeId))
          throw new RequestError(400, '成品类型或分集 ID 无效');
        const result = backend.deleteArtifact({ ...request, episodeId, kind: body.type });
        return result.success ? json(res, 200, result) : failure(res, result.notFound ? 404 : 409, result.error);
      }
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        const health = backend.health();
        const { error, ...details } = health;
        return json(res, health.success ? 200 : 503,
          health.success ? details : { code: 'SERVICE_UNAVAILABLE', message: error || 'Worker 暂不可用', ...details });
      }
      if (req.method === 'GET' && url.pathname === '/v1/search') {
        const keyword = (url.searchParams.get('q') || '').trim();
        if (!keyword || Array.from(keyword).length > 120) throw new RequestError(400, '搜索词须为 1 至 120 字');
        const options = searchOptions(url.searchParams);
        return await lookup(res, signal => backend.search(keyword, options, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/series') {
        const request = seriesRequest(url.searchParams.get('source') ?? undefined, url.searchParams.get('seriesId'));
        return await lookup(res, signal => backend.getSeries(request, signal), true);
      }
      if (req.method === 'GET' && url.pathname === '/v1/episode') {
        const request = episodeRequest(url.searchParams);
        return await lookup(res, signal => backend.getEpisode(request, signal), true);
      }
      if (req.method === 'GET' && url.pathname === '/v1/categories') {
        const request = publicCategoryRequest(url.searchParams);
        if (!request.category) {
          if (url.searchParams.has('page')) throw new RequestError(400, '请指定要浏览的分类');
          return await lookup(res, signal => backend.listCategories(request.source, signal));
        }
        const page = queryInteger(url.searchParams, 'page', 1, { max: MAX_CATALOG_PAGE });
        return await lookup(res, signal => backend.getCategoryPage(request, page, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/rankings') {
        const ranking = url.searchParams.get('ranking');
        const source = url.searchParams.get('source');
        if ((source && source !== 'hongguo') || url.searchParams.has('limit') || url.searchParams.has('page'))
          throw new RequestError(400, '榜单固定为红果，返回前 100 部');
        return await lookup(res, signal => backend.getRankings(ranking, signal));
      }
      if (req.method === 'POST' && ['/v1/download-jobs', '/v1/update-jobs'].includes(url.pathname)) {
        const key = req.headers['idempotency-key'];
        if (key !== undefined && !/^[!-~]{1,128}$/.test(key)) throw new RequestError(400, 'Idempotency-Key 无效');
        const items = batchRequest(await readJson(req, MAX_DOWNLOAD_BODY));
        const operation = url.pathname === '/v1/update-jobs' ? 'update' : 'download';
        const result = backend.submit({ items, operation, key });
        if (result.conflict) throw new RequestError(409, '该 Idempotency-Key 已用于其他请求', 'IDEMPOTENCY_CONFLICT');
        return json(res, result.reused ? 200 : 202, result, { Location: '/v1/download-jobs/' + result.batchId });
      }
      const route = /^\/v1\/download-jobs\/([a-f0-9-]{36}|[a-f0-9]{64})$/.exec(url.pathname);
      if (req.method === 'GET' && (route || url.pathname === '/v1/download-jobs')) {
        if ([...url.searchParams.keys()].some(name => name !== 'offset' && name !== 'limit'))
          throw new RequestError(400, '批次分页请使用 offset 和 limit');
        const offset = queryInteger(url.searchParams, 'offset', 0, { min: 0 });
        const limit = queryInteger(url.searchParams, 'limit', 20, { max: 100 });
        const result = route ? backend.getJob(route[1], { offset, limit }) : backend.listJobs({ offset, limit });
        if (!result) throw new RequestError(404, '下载批次不存在');
        return json(res, 200, result);
      }
      throw new RequestError(404, '接口不存在');
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const status = error instanceof RequestError || error.code === 'WORKER_UNAVAILABLE' ? error.status : 500;
      failure(res, status, status === 500 ? '下载服务暂时无法完成请求' : error.message, status === 500 ? undefined : error.code);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => { server.off('error', reject); resolve(); });
  });
  return server;
}

module.exports = { downloadServiceOptions, startDownloadService };
