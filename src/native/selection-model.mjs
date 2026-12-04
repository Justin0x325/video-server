export const SELECTION_SOURCES = { hongguo: '红果', xifan: '西饭', hema: '河马' };
const HONGGUO_CATEGORIES = new Set(['真人剧', '漫剧', 'AI剧', '创作者合集']);
const HONGGUO_RANK_TYPES = new Map([
  ['hot-drama', ''], ['综合热播榜', ''], ['热播榜', ''],
  ['hot-real-drama', '真人剧'], ['真人热播榜', '真人剧'], ['真人剧热播榜', '真人剧'],
  ['hot-comic-drama', '漫剧'], ['漫剧热播榜', '漫剧'],
  ['hot-ai-drama', 'AI剧'], ['AI热播榜', 'AI剧'], ['AI剧热播榜', 'AI剧'],
]);
const GENERIC_TAGS = new Set(['全部', '未分类', '短剧', '红果短剧', '西饭短剧', '河马短剧', '男频', '女频', '搜索结果', '热播', '热门']);
const rankKey = value => value.replace(/\s+/g, '');

export function selectionSource(seriesId) {
  if (typeof seriesId !== 'string') return '';
  if (/^\d{1,30}$/.test(seriesId)) return 'hongguo';
  if (/^xifan:[a-zA-Z0-9_-]{1,200}:[a-zA-Z0-9_-]{1,200}$/.test(seriesId)) return 'xifan';
  if (/^hema:\d{1,30}$/.test(seriesId)) return 'hema';
  return '';
}

export function normalizeSelectionItem(item) {
  const seriesId = item?.seriesId;
  const text = (value, max) => typeof value === 'string' ? Array.from(value.trim()).slice(0, max).join('') : '';
  const title = text(item?.title, 160);
  const source = selectionSource(seriesId);
  if (!source || !title || item.source && item.source !== source) return null;
  const contentType = typeof item.contentType === 'number' || typeof item.contentType === 'string' ? String(item.contentType) : '';
  const category = text(item.category, 80);
  const genre = text(item.genre, 80);
  const grouping = source === 'hongguo' && HONGGUO_RANK_TYPES.has(rankKey(category))
    ? classifyRankingSelection(category, { tags: genre ? [genre] : [], content_type: contentType })
    : { category: !category || category === '搜索结果' ? '未分类' : category, genre,
      ...(item.needsCategoryLookup === true && source === 'hongguo' && HONGGUO_CATEGORIES.has(category) && !genre ? { needsCategoryLookup: true } : {}) };
  return { seriesId, source, title, ...grouping,
    contentType: /^\d{1,10}$/.test(contentType) ? contentType : '' };
}

export function classifySearchSelection(source, { tags, content_type: contentType } = {}, knownType = '') {
  const labels = (Array.isArray(tags) ? tags : []).filter(tag => typeof tag === 'string')
    .map(tag => tag.trim()).filter(tag => tag && !GENERIC_TAGS.has(tag) && !HONGGUO_RANK_TYPES.has(rankKey(tag)));
  if (source === 'hongguo') {
    const type = knownType || labels.find(tag => HONGGUO_CATEGORIES.has(tag))
      || (String(contentType) === '1' ? '真人剧' : String(contentType) === '1003' ? '创作者合集' : '');
    const genre = labels.find(tag => !HONGGUO_CATEGORIES.has(tag)) || '';
    if (type) return { category: type, genre };
  }
  return { category: labels[0] || '未分类', genre: '' };
}

export function classifyRankingSelection(ranking, detail) {
  const classification = classifySearchSelection('hongguo', detail, HONGGUO_RANK_TYPES.get(rankKey(ranking)));
  return HONGGUO_CATEGORIES.has(classification.category) && !classification.genre
    ? { ...classification, needsCategoryLookup: true } : classification;
}

export function mergeSelectionItems(current, additions) {
  const result = new Map(current.map(item => [item.seriesId, item]));
  for (const value of additions) {
    const item = normalizeSelectionItem(value);
    if (item && !result.has(item.seriesId)) result.set(item.seriesId, item);
  }
  return [...result.values()];
}
