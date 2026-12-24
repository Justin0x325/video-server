// SPDX-License-Identifier: GPL-3.0-only
'use strict';
const sdk = require('./openhongguo-source');
const { fromSources } = require('./source-order');
const { joinSharedRequest, requestContext } = require('./request-signal');
const { cleanTitle } = require('./hongguo-app-search');

const genres = { 'real-drama': 'short_play', 'comic-drama': 'comic_series', 'ai-drama': 'ai_series' };
const pages = new Map(), pending = new Map();

function sdkPage(data, cursor) {
  if (!Array.isArray(data?.items) || typeof data.has_more !== 'boolean')
    throw new Error('SDK 列表格式无效');
  if (data.has_more && (!data.items.length || typeof data.cursor !== 'string' ||
      !data.cursor || data.cursor === cursor || data.cursor.length > 8192))
    throw new Error('SDK 列表没有有效的下一页游标');
  const results = data.items.map(item => {
    const title = cleanTitle(item?.title);
    if (typeof item?.id !== 'string' || !/^[1-9]\d{0,29}$/.test(item.id) || !title)
      throw new Error('SDK 节目标识或标题无效');
    return { series_id: item.id, series_title: title, episode_count: item.episode_count ?? null,
      ...(['1001', '1004'].includes(String(item.content_type)) && { content_type: String(item.content_type) }) };
  });
  return { success: true, results, hasMore: data.has_more, cursor: data.has_more ? data.cursor : null };
}

async function sdkCategory(category, theme, previous, signal) {
  const genre = genres[category];
  let filters = previous?.genres;
  if (!filters) {
    const panel = await sdk.filterPanel(genre, { signal });
    const options = panel.find(row => row.key === 'category_dim_theme')?.options;
    if (!Array.isArray(options)) throw new Error('SDK 题材列表无效');
    filters = options.filter(row => /^cate_\d{1,8}$/.test(row.value) && row.name)
      .map(row => ({ slug: row.value.replace('_', '-'), label: cleanTitle(row.name) }));
  }
  if (theme && !filters.some(row => row.slug === theme))
    throw Object.assign(new Error('题材无效'), { code: 'INVALID_CATALOG' });
  const data = await sdk.filter({ genre: [genre], sort: ['hot_score'],
    category_dim_theme: theme ? [theme.replace('-', '_')] : [] }, previous?.cursor, { signal });
  return { ...sdkPage(data, previous?.cursor), genres: filters };
}

// Interactive callers supply page numbers. Batch callers own a durable continuation instead.
async function categoryPage({ category, genre = '', page, scan, ranking, browse }) {
  if (ranking) return fromSources('ranking', { web: () => browse('web') });
  const theme = /^cate-\d{1,8}$/.test(genre);
  if (!Object.hasOwn(genres, category) || (genre && !theme)) return browse('web');
  const key = category + '/' + genre;
  async function load(signal) {
    let session = pages.get(key);
    if (session?.expires <= Date.now()) {
      if (!scan && page > 1 && session.rows.get(1)?.cursorPage)
        throw new Error('分类游标已过期，请从第一页重新查询');
      session = null;
    }
    if (!scan && session?.rows.has(page)) {
      session.expires = Date.now() + 120000;
      return session.rows.get(page);
    }
    const previous = scan ? scan.continuation : session?.rows.get(page - 1)?.continuation;
    if (page > 1 && !previous && session && !scan) throw new Error('请按顺序读取分类页');
    // A legacy scan or direct numbered deep link carries no App cursor.
    if (page > 1 && !previous && theme) throw new Error('题材游标已过期，请从第一页重新查询');
    if (page > 1 && previous && previous.provider !== 'web' && !previous.cursor)
      throw new Error('分类已到最后一页');
    const pinned = previous?.provider || (page > 1 ? 'web' : undefined);
    const read = async provider => {
      let result;
      if (provider === 'openhongguo') result = { ...await sdkCategory(category, genre, previous, signal), page };
      else if (provider === 'app') {
        result = await browse('app', genre.replace('-', '_'), previous);
        if (!result.success) throw Object.assign(new Error(result.error), { code: result.code });
        result = { ...result, genres: result.genres.map(row => ({ ...row, slug: row.slug.replace('_', '-') })) };
      } else result = await browse('web');
      if (result.success && result.page !== page) throw new Error('来源返回了错误的目录页');
      const continuation = { provider, cursor: result.cursor, genres: result.genres };
      return { ...result, cursorPage: provider !== 'web', continuation };
    };
    const result = await fromSources('category', {
      openhongguo: () => read('openhongguo'), app: () => read('app'),
      web: theme ? null : () => read('web'),
    }, { pinned, signal });
    if (!scan && result.success) {
      if (!session) {
        session = { rows: new Map(), expires: Date.now() + 120000 };
        pages.set(key, session);
        if (pages.size > 32) pages.delete(pages.keys().next().value);
      }
      session.expires = Date.now() + 120000;
      session.rows.set(page, result);
      if (session.rows.size > 50) session.rows.delete([...session.rows.keys()].find(key => key !== 1));
    }
    return result;
  }
  return scan ? load(requestContext()?.signal)
    : joinSharedRequest(pending, key + '/' + page, load);
}

module.exports = { sdkPage, categoryPage };
