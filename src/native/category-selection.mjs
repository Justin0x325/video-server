import { classifyRankingSelection, classifySearchSelection, normalizeSelectionItem } from './selection-model.mjs';

export const VIDEO_CATEGORIES = ['real-drama', 'comic-drama', 'ai-drama'];

export function categoryDownloadAvailability(item, detail) {
  const total = Math.max(item.episodeTotal || 0, detail?.total || 0);
  const completion = detail?.completion || item.completion || 'unknown';
  const downloadable = Number.isSafeInteger(detail?.downloadable) && detail.downloadable >= 0 ? detail.downloadable : null;
  const whole = completion === 'completed' && total > 0 && downloadable === total;
  const unresolved = downloadable === null || (downloadable === total && completion === 'unknown');
  return { total, completion, downloadable, whole, unresolved };
}

export function readSelectionCategoryPage(page, result, selection) {
  if (!result?.success || result.unsupported) throw new Error(result?.error || '无法读取分类目录');
  if (result.page !== page || !Array.isArray(result.results)) throw new Error('来源返回了错误的目录页');
  const entries = result.results.map(row => {
    let classification = { category: selection.categoryLabel, genre: selection.genreLabel || '' };
    if (selection.ranking) classification = classifyRankingSelection(selection.ranking, row);
    else if (selection.source === 'hongguo' && !selection.genreLabel)
      classification = classifySearchSelection(selection.source, row, selection.categoryLabel);
    else if (selection.source === 'hema' && selection.categoryLabel === '全部')
      classification = classifySearchSelection(selection.source, row);
    const item = normalizeSelectionItem({ seriesId: row.series_id, source: selection.source, title: row.series_title,
      ...classification, contentType: row.content_type });
    if (!item) return null;
    const total = Number(row.episode_label?.match(/^全\s*(\d+)\s*集$/)?.[1] || row.episode_count);
    return { ...item,
      episodeTotal: Number.isSafeInteger(total) && total > 0 ? total : null,
      completion: ['completed', 'ongoing'].includes(row.completion_status) ? row.completion_status : 'unknown',
      ...(selection.ranking && Number.isSafeInteger(row.rank) && row.rank > 0 ? { rank: row.rank } : {}),
    };
  });
  if (entries.some(item => !item)) throw new Error('来源目录中有无法识别的短剧');
  let hasMore;
  if (selection.source === 'hongguo' && Number.isSafeInteger(result.totalPages) && result.totalPages >= page) {
    hasMore = page < result.totalPages;
  } else if (selection.source === 'hongguo' && result.cursorPage && typeof result.hasMore === 'boolean') {
    hasMore = result.hasMore;
  } else if (selection.source !== 'hongguo' && typeof result.hasMore === 'boolean') {
    hasMore = result.hasMore;
    if (hasMore && result.nextPage !== page + 1) throw new Error('来源返回了错误的下一页');
  } else if (selection.source === 'hongguo' && entries.length === 0 && page === 1 && result.totalPages === 0 && result.total === 0) {
    hasMore = false;
  } else throw new Error('来源未提供有效的分类分页信息');
  if (!entries.length && (hasMore || selection.source === 'hongguo' && result.total > 0)) throw new Error('来源在分类中返回了空白页');
  return { entries, hasMore };
}

export async function scanSelectionCategory(selection, cursor, { fetchPage, cancelled, onProgress, signal, parallel = 1 }) {
  if (cursor.nextPage === null) return;
  const pending = new Map();
  let windowSize = 1, lastPage = Infinity, finishOnAbort;
  const aborted = signal && new Promise(resolve => {
    finishOnAbort = () => resolve(null);
    signal.addEventListener('abort', finishOnAbort, { once: true });
  });
  cursor.repeatedFrom = null;
  function queuePages(first) {
    for (let page = first; page < first + windowSize && page <= lastPage; page++) {
      if (!pending.has(page))
        pending.set(page, Promise.resolve().then(() => fetchPage(page)).then(result => ({ result }), error => ({ error })));
    }
  }
  try {
    while (cursor.nextPage !== null && !cancelled() && !signal?.aborted) {
      const page = cursor.nextPage;
      try {
        queuePages(page);
        const request = pending.get(page);
        const response = await (aborted ? Promise.race([request, aborted]) : request);
        if (!response || cancelled() || signal?.aborted) return;
        pending.delete(page);
        if ('error' in response) throw response.error;
        const { result } = response;
        const { entries, hasMore } = readSelectionCategoryPage(page, result, selection);
        const additions = entries.filter(item => !cursor.items.has(item.seriesId));
        const duplicate = entries.length > 0 && additions.length === 0;
        if (duplicate && hasMore && selection.source !== 'xifan')
          throw new Error('来源重复返回了已扫描的目录页');
        cursor.duplicatePages = duplicate && hasMore ? (cursor.duplicatePages || 0) + 1 : 0;
        for (const item of additions) cursor.items.set(item.seriesId, item);
        cursor.nextPage = hasMore ? page + 1 : null;
        cursor.pages = page;
        if (cursor.duplicatePages >= 3) {
          cursor.repeatedFrom = page - cursor.duplicatePages + 1;
          cursor.nextPage = null;
        }
        onProgress(cursor.pages, cursor.items.size);
        if (selection.source === 'hongguo' && result.totalPages >= page) lastPage = result.totalPages;
        windowSize = Math.max(1, Math.min(3, parallel));
      } catch (error) {
        if (cancelled() || signal?.aborted) return;
        throw Object.assign(error, { page });
      }
    }
  } finally {
    if (signal) signal.removeEventListener('abort', finishOnAbort);
  }
}
