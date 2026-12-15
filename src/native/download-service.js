// SPDX-License-Identifier: GPL-3.0-only
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { timingSafeEqual } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { normalizeDownloadQuality } = require('./download-quality');
const { METADATA_PARTS } = require('./download-state');
const { TYPES, outputsForTypes } = require('./collection-state');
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
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req, optional = false, limit = 4096) {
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
  if (!bytes && optional) return {};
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

function outputTypes(values) {
  if (!Array.isArray(values) || !values.length || values.some(value => !['media', 'metadata'].includes(value)))
    throw new RequestError(400, 'outputs 须指定 media 或 metadata');
  return ['media', 'metadata'].filter(value => values.includes(value));
}

function batchRequest(body) {
  if (body?.items !== undefined) {
    if (['seriesId', 'seriesIds', 'outputs'].some(field => body[field] !== undefined))
      throw new RequestError(400, 'items 须与旧版提交字段分开使用');
    if (!Array.isArray(body.items) || !body.items.length) throw new RequestError(400, '请提交非空 items 数组');
    if (body.items.length > MAX_BATCH_SERIES) throw new RequestError(400, '每批最多提交 500 个剧目');
    const source = sourceOf(body.source);
    const typesBySeries = new Map();
    for (const item of body.items) {
      const { seriesId } = seriesRequest(source, item?.seriesId);
      const types = item?.types;
      if (!Array.isArray(types) || !types.length || types.some(type => !TYPES.includes(type)))
        throw new RequestError(400, 'types 须指定 media、metadata、comments 或 danmaku');
      const already = typesBySeries.get(seriesId) || [];
      typesBySeries.set(seriesId, TYPES.filter(type => already.includes(type) || types.includes(type)));
    }
    return { source, seriesIds: [...typesBySeries.keys()], outputs: outputsForTypes([...typesBySeries.values()].flat()),
      typesBySeries: Object.fromEntries(typesBySeries) };
  }
  if (body?.seriesIds === undefined && body?.outputs === undefined) return seriesRequest(body?.source, body?.seriesId);
  if (body.seriesId !== undefined || !Array.isArray(body.seriesIds) || !body.seriesIds.length)
    throw new RequestError(400, '请提交非空 seriesIds 数组');
  if (body.seriesIds.length > MAX_BATCH_SERIES) throw new RequestError(400, '每批最多提交 500 个剧目 ID');
  const source = sourceOf(body.source);
  const seriesIds = [...new Set(body.seriesIds.map(id => seriesRequest(source, id).seriesId))];
  return { source, seriesIds, outputs: outputTypes(body.outputs) };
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

function publicCategoryRequest(params) {
  const source = sourceOf(params.get('source') ?? undefined);
  const category = params.get('category');
  const genre = params.get('genre') ?? '';
  if (source === 'hongguo') {
    if (!HONGGUO_CATEGORIES.has(category)) throw new RequestError(400, '红果分类须为 real-drama、comic-drama 或 ai-drama');
    return categoryRequest(source, category, genre);
  }
  if (category !== null) throw new RequestError(400, 'category 仅用于红果');
  return genre ? categoryRequest(source, genre) : { source };
}

function episodeRequest(params) {
  const series = seriesRequest(params.get('source') ?? undefined, params.get('seriesId'));
  const episodeId = params.get('episodeId');
  const tail = episodeId?.slice(series.seriesId.length + 1);
  const valid = series.source === 'hongguo' ? /^\d{6,30}$/.test(episodeId)
    : episodeId?.startsWith(series.seriesId + ':') &&
      (series.source === 'hema' ? /^\d{1,30}$/.test(tail) : /^[a-zA-Z0-9_-]{1,200}$/.test(tail));
  if (!valid) throw new RequestError(400, '请提供与剧目匹配的分集 ID');
  return { ...series, episodeId };
}

function searchOptions(params) {
  const source = sourceOf(params.get('source') ?? undefined);
  if (['page', 'cursor', 'channel'].some(name => params.has(name)))
    throw new RequestError(400, '搜索请使用 limit 指定返回的剧目数');
  return { source, limit: queryInteger(params, 'limit', 20, { max: 100 }) };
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
  async function lookup(res, operation, unwrap = false) {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    const timer = setTimeout(() => controller.abort(new DOMException('Upstream lookup timed out', 'TimeoutError')), interactiveTimeout);
    res.once('close', disconnect);
    try {
      const result = await withAbort(operation(controller.signal), controller.signal);
      if (!res.destroyed) return json(res, result.success ? 200 : result.invalid ? 400 : result.notFound ? 404 : 502, result.success && unwrap ? result.document : result);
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
      if (req.method === 'POST' && url.pathname === '/internal/artifacts/delete') {
        const body = await readJson(req);
        const request = seriesRequest(body?.source ?? selectionSource(body?.seriesId), body?.seriesId);
        const episodeId = body?.episodeId ?? '';
        if (typeof episodeId !== 'string') throw new RequestError(400, '分集 ID 无效');
        if (episodeId) episodeRequest(new URLSearchParams({ ...request, episodeId }));
        if (!['media', 'metadata', 'comments', 'danmaku'].includes(body?.type) || (body.type !== 'metadata' && !episodeId))
          throw new RequestError(400, '成品类型或分集 ID 无效');
        const result = backend.deleteArtifact({ ...request, episodeId, kind: body.type });
        return json(res, result.success ? 200 : result.notFound ? 404 : 409, result);
      }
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
      if (req.method === 'GET' && url.pathname === '/v1/series/metadata') {
        const request = seriesRequest(url.searchParams.get('source') ?? undefined, url.searchParams.get('seriesId'));
        return await lookup(res, signal => backend.getSeriesMetadata(request, signal), true);
      }
      if (req.method === 'GET' && url.pathname === '/v1/episode/metadata') {
        const request = episodeRequest(url.searchParams);
        return await lookup(res, signal => backend.getEpisodeMetadata(request, signal));
      }
      if (req.method === 'GET' && url.pathname === '/v1/categories') {
        const request = publicCategoryRequest(url.searchParams);
        if (!request.category) return await lookup(res, signal => backend.listCategories(request.source, signal));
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
        const body = await readJson(req, false, url.pathname === '/v1/download-jobs' ? MAX_DOWNLOAD_BODY : 4096);
        const options = submissionOptions(body, req.headers['idempotency-key']);
        const result = url.pathname === '/v1/download-jobs' ? backend.submit({ ...batchRequest(body), ...options })
          : backend.submitCategory({ ...categoryRequest(body?.source, body?.category, body?.genre), ...categoryLimits(body), ...options,
            startPage: body?.startPage === undefined ? 1 : readInteger(body.startPage, 'startPage', { max: MAX_CATALOG_PAGE }) });
        if (result.invalid) throw new RequestError(400, result.error);
        if (result.conflict) throw new RequestError(409, '该 Idempotency-Key 已用于其他下载请求');
        return json(res, result.reused ? 200 : 202, result, { Location: '/v1/download-jobs/' + (result.jobId || result.id) });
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
          if (['pause', 'resume', 'cancel', 'retry', 'continue'].includes(action) && backend.modernJob?.(id))
            throw new RequestError(404, '批次接口不存在');
          if (action === 'retry') result = await backend.retry(id);
          else if (action === 'continue') {
            const body = await readJson(req);
            result = backend.continueCategory(id, { ...categoryLimits(body), round: readInteger(body?.round, 'round', { min: 2 }) });
          } else if (action === 'check-update') {
            const body = await readJson(req, true);
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, '检查条件无效');
            const options = {};
            if (body.outputs !== undefined) options.outputs = outputTypes(body.outputs);
            if (body.metadataParts !== undefined) {
              if (!Array.isArray(body.metadataParts) || !body.metadataParts.length
                  || body.metadataParts.some(part => !METADATA_PARTS.includes(part)))
                throw new RequestError(400, 'metadataParts 须指定 base、comments 或 danmaku');
              options.metadataParts = METADATA_PARTS.filter(part => body.metadataParts.includes(part));
            }
            for (const field of ['refreshSeriesMetadata', 'refreshEpisodeMetadata']) {
              if (body[field] !== undefined && typeof body[field] !== 'boolean') throw new RequestError(400, '刷新选项须为布尔值');
              if (body[field] !== undefined) options[field] = body[field];
            }
            result = backend.checkUpdate(id, options);
          } else if (action === 'apply-update') {
            const { previewId, outputs } = await readJson(req) || {};
            if (typeof previewId !== 'string' || !/^[a-f0-9-]{36}$/.test(previewId)) throw new RequestError(400, '核对 ID 无效');
            result = backend.applyUpdate(id, previewId, outputs === undefined ? undefined : outputTypes(outputs));
          } else result = backend.control(id, action);
          if (!result.success) throw new RequestError(409, result.error);
          return json(res, result.reused ? 200 : 202, result, { Location: '/v1/download-jobs/' + (result.jobId || id) });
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
