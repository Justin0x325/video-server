const assert = require('node:assert/strict');
const { test } = require('node:test');

const start = () => ({ items: new Map(), nextPage: 1, pages: 0 });
const entry = (id, tags = []) => ({ series_id: id, series_title: `剧名 ${id}`, tags });
const catalogPage = (page, results, options) => ({ success: true, page, results, ...options });

test('full-series availability excludes partial access and unconfirmed completion', async () => {
  const { categoryDownloadAvailability } = await import('./category-selection.mjs');
  const item = { episodeTotal: 62, completion: 'completed' };
  assert.equal(categoryDownloadAvailability(item, { downloadable: 5, total: 62 }).whole, false);
  assert.equal(categoryDownloadAvailability(item, { downloadable: 5, total: 5 }).whole, false);
  assert.equal(categoryDownloadAvailability(item, { downloadable: 62, total: 62 }).whole, true);
  assert.equal(categoryDownloadAvailability(item, { downloadable: 62, total: 62, completion: 'ongoing' }).whole, false);
  assert.equal(categoryDownloadAvailability({ ...item, completion: 'unknown' }, { downloadable: 62, total: 62 }).unresolved, true);
  assert.equal(categoryDownloadAvailability(item, { error: true }).unresolved, true);
});

test('official category scans through the last page and deduplicates source IDs', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  const visited = [], progress = [];
  const rows = [[entry('1', ['热门', '都市']), entry('2')], [entry('2'), entry('3')], [entry('4')]];
  await scanSelectionCategory({ source: 'hongguo', categoryLabel: '真人剧' }, cursor, {
    fetchPage(page) { visited.push(page); return catalogPage(page, rows[page - 1], { total: 4, totalPages: 3 }); },
    cancelled: () => false,
    onProgress: (...counts) => progress.push(counts),
  });
  assert.deepEqual(visited, [1, 2, 3]);
  assert.deepEqual(progress, [[1, 2], [2, 3], [3, 4]]);
  assert.equal(cursor.nextPage, null);
  assert.deepEqual([...cursor.items.values()].map(item => [item.seriesId, item.category, item.genre]), [
    ['1', '真人剧', '都市'], ['2', '真人剧', ''], ['3', '真人剧', ''], ['4', '真人剧', ''],
  ]);
});

test('official chart keeps page order and rank while assigning the drama useable categories', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const rows = [
    [{ ...entry('9', ['都市']), rank: 1 }, { ...entry('2', ['漫剧', '奇幻']), rank: 2 }],
    [{ ...entry('3'), rank: 3 }],
  ];
  const options = {
    fetchPage: page => catalogPage(page, rows[page - 1], { totalPages: 2, total: 0 }),
    cancelled: () => false,
    onProgress() {},
  };
  const overall = start();
  await scanSelectionCategory({ source: 'hongguo', categoryLabel: '综合热播榜', ranking: 'hot-drama' }, overall, options);
  assert.deepEqual([...overall.items.values()].map(item => [item.seriesId, item.rank, item.category, item.genre]), [
    ['9', 1, '都市', ''], ['2', 2, '漫剧', '奇幻'], ['3', 3, '未分类', ''],
  ]);
  const ai = start();
  await scanSelectionCategory({ source: 'hongguo', categoryLabel: 'AI 热播榜', ranking: 'hot-ai-drama' }, ai, options);
  assert.equal(ai.items.get('3').category, 'AI剧');
  assert.equal(ai.items.get('3').needsCategoryLookup, true);
});

test('the Hema all-catalog option uses source tags for download categories', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  await scanSelectionCategory({ source: 'hema', categoryLabel: '全部' }, cursor, {
    fetchPage: page => catalogPage(page, [entry('hema:1', ['全部', '青春']), entry('hema:2')], { hasMore: false }),
    cancelled: () => false,
    onProgress() {},
  });
  assert.deepEqual([...cursor.items.values()].map(item => item.category), ['青春', '未分类']);
});

test('batch catalog keeps reported completion and total separate from download availability', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  await scanSelectionCategory({ source: 'hongguo', categoryLabel: '真人剧' }, cursor, {
    fetchPage: page => catalogPage(page, [
      { ...entry('1'), completion_status: 'completed', episode_label: '全 60 集', episode_count: 55 },
      { ...entry('2'), completion_status: 'ongoing', episode_count: 32 },
      { ...entry('3'), episode_count: 80 },
    ], { totalPages: 1 }),
    cancelled: () => false, onProgress() {},
  });
  assert.deepEqual([...cursor.items.values()].map(item => [item.completion, item.episodeTotal, item.downloadable]), [
    ['completed', 60, undefined], ['ongoing', 32, undefined], ['unknown', 80, undefined],
  ]);
});

test('catalogs without totals use next links and continue from the exact stopped or failed page', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  let stopped = false, malformed = true;
  const visited = [];
  const selection = { source: 'hema', categoryLabel: '都市' };
  const options = {
    fetchPage(page) {
      visited.push(page);
      if (page === 2 && malformed) return catalogPage(page, [entry('hema:2')], { hasMore: true, nextPage: 4 });
      return catalogPage(page, page === 3 ? [] : [entry(`hema:${page}`)], { hasMore: page < 3, nextPage: page < 3 ? page + 1 : null });
    },
    cancelled: () => stopped,
    onProgress(pages) { if (pages === 1) stopped = true; },
  };
  await scanSelectionCategory(selection, cursor, options);
  assert.equal(cursor.nextPage, 2);
  stopped = false;
  await assert.rejects(scanSelectionCategory(selection, cursor, options), error => error.page === 2 && /下一页/.test(error.message));
  assert.deepEqual([...cursor.items.keys()], ['hema:1']);
  malformed = false;
  await scanSelectionCategory(selection, cursor, options);
  assert.deepEqual(visited, [1, 2, 2, 3]);
  assert.deepEqual([...cursor.items.keys()], ['hema:1', 'hema:2']);
  assert.equal(cursor.pages, 3);
  assert.equal(cursor.nextPage, null);
});

test('an isolated Xifan duplicate is skipped and three more duplicates end the scan with its results intact', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  const selection = { source: 'xifan', categoryLabel: '都市' };
  const options = {
    fetchPage(page) {
      const id = page < 3 ? 1 : page < 7 ? 3 : 7;
      return catalogPage(page, [entry(`xifan:short:${id}`)], { hasMore: page < 7, nextPage: page < 7 ? page + 1 : null });
    },
    cancelled: () => false,
    onProgress() {},
  };
  await scanSelectionCategory(selection, cursor, options);
  assert.equal(cursor.repeatedFrom, 4);
  assert.equal(cursor.pages, 6);
  assert.equal(cursor.nextPage, null);
  await scanSelectionCategory(selection, cursor, {
    ...options, fetchPage: () => assert.fail('an ended scan must not request more pages'),
  });
  assert.equal(cursor.repeatedFrom, 4);
  assert.deepEqual([...cursor.items.keys()], ['xifan:short:1', 'xifan:short:3']);
});

test('invalid pagination on Xifan can still be retried at the affected page', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  const selection = { source: 'xifan', categoryLabel: '都市' };
  const options = { cancelled: () => false, onProgress() {} };
  await assert.rejects(scanSelectionCategory(selection, cursor, {
    ...options, fetchPage: page => catalogPage(page, [entry('xifan:short:1')], { totalPages: 0 }),
  }), error => error.page === 1 && /分页/.test(error.message));
  assert.equal(cursor.nextPage, 1);
  await scanSelectionCategory(selection, cursor, {
    ...options, fetchPage: page => catalogPage(page, [entry('xifan:short:1')], { hasMore: false }),
  });
  assert.equal(cursor.nextPage, null);
  assert.deepEqual([...cursor.items.keys()], ['xifan:short:1']);
});

test('parallel category requests keep source order and stopping leaves the first unconfirmed page pending', async () => {
  const { scanSelectionCategory } = await import('./category-selection.mjs');
  const cursor = start();
  const controller = new AbortController();
  const pending = new Map();
  const scan = scanSelectionCategory({ source: 'hongguo', categoryLabel: '真人剧' }, cursor, {
    signal: controller.signal, parallel: 3, cancelled: () => false, onProgress() {},
    fetchPage(page) {
      if (page === 1) return catalogPage(1, [entry('1')], { totalPages: 4 });
      return new Promise(resolve => pending.set(page, resolve));
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...pending.keys()], [2, 3, 4]);
  pending.get(3)(catalogPage(3, [entry('3')], { totalPages: 4 }));
  pending.get(4)(catalogPage(4, [entry('4')], { totalPages: 4 }));
  controller.abort();
  await scan;
  assert.equal(cursor.nextPage, 2);
  assert.deepEqual([...cursor.items.keys()], ['1']);
  pending.get(2)(catalogPage(2, [entry('2')], { totalPages: 4 }));
  await scanSelectionCategory({ source: 'hongguo', categoryLabel: '真人剧' }, cursor, {
    parallel: 3, cancelled: () => false, onProgress() {},
    fetchPage: page => catalogPage(page, [entry(String(page))], { totalPages: 4 }),
  });
  assert.equal(cursor.nextPage, null);
  assert.deepEqual([...cursor.items.keys()], ['1', '2', '3', '4']);
});
