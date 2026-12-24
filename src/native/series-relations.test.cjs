// SPDX-License-Identifier: GPL-3.0-only
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const axios = require('axios');
const { createOpenhongguoSource } = require('./openhongguo-source');
const { readSeriesMetadata } = require('./service-metadata');

const sid = '7609630308928867352';
const next = '7609630308928867353';
const albumId = '7609630308928867354';
const directory = { series_id: sid, total: 1, episodes: [{ vid: '123456', vid_index: 1 }] };

test('SDK programme metadata uses official rows, reuses album fallback and never searches by title', async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'hg-relations-'));
  const env = process.env.HG_DOWNLOAD_SERVICE_DATA;
  process.env.HG_DOWNLOAD_SERVICE_DATA = root;
  const adapter = axios.defaults.adapter;
  t.after(async () => {
    axios.defaults.adapter = adapter;
    if (env === undefined) delete process.env.HG_DOWNLOAD_SERVICE_DATA;
    else process.env.HG_DOWNLOAD_SERVICE_DATA = env;
    await fs.rm(root, { recursive: true, force: true });
  });
  const calls = [];
  let showSeasons = true, showAlbum = true, showType = 160, label = '相关作品', extra = [];
  axios.defaults.adapter = async config => {
    const url = new URL(config.url);
    const route = url.pathname;
    calls.push([route, config.hgQueue]);
    let payload;
    if (route.includes('device_register')) payload = { new_user: 1, device_id_str: '7100000000000001', install_id_str: '7100000000000002' };
    else if (route.includes('/video_detail/')) payload = { code: 0, data: { video_data: {
      series_id: sid, series_title: '第一季', related_album_id: albumId, is_multi_season: true,
    }, video_relate_book: { ShowInEpisodeIndex: [3], book_info: { book_id: '7612345678901235', book_name: '原著',
      creation_status: '0', read_count: '123', tags: '悬疑, 都市', thumb_url: 'https://img.example/book.jpg?secret=1' } } } };
    else if (route.includes('/album_detail/')) payload = showAlbum ? { code: 0, data: { album_data: {
      album_id_str: albumId, album_title: '合集', album_intro: '简介',
      series_list: [{ series_id: sid, season_index: 1 }, { series_id: next, season_index: 2 }],
    } } } : { code: 101001 };
    else if (route.includes('/plan/')) payload = { code: 0, data: [
      ...(showSeasons ? [{ show_type: 547, video_data: [
        { series_id: next, season_index: 2, title: '第二季' }, { series_id: sid, season_index: 1, title: '第一季' },
      ] }] : []),
      { show_type: showType, cell_name: label, session_id: 'private-session',
        video_data: [{ series_id: '7612345678901234', series_title: '推荐作品', series_cover: 'https://img.example/a.jpg?secret=1' }] },
      ...extra,
    ] };
    else payload = { code: 0, data: {} };
    const json = JSON.stringify(payload).replace('"7612345678901235"', '7612345678901235');
    return { status: 200, headers: { 'content-encoding': 'gzip' }, data: require('node:zlib').gzipSync(json), config };
  };
  t.mock.method(axios, 'get', async () => ({ data: 'window._ROUTER_DATA=' + JSON.stringify({ loaderData: {
    detail_page: { seriesDetail: { series_id: sid, series_name: '第一季' } },
  } }) + ';' }));
  const request = { source: 'hongguo', seriesId: sid, directory };
  const doc = await readSeriesMetadata(request);
  assert.deepEqual(doc.related_works?.seasons.map(row => row.series_id), [sid, next], JSON.stringify(calls));
  assert.deepEqual(JSON.parse(JSON.stringify(doc.novel)), { book_id: '7612345678901235', title: '原著',
    status: 0, reads: 123, tags: ['悬疑', '都市'], show_at_episode: 3, cover_url: 'https://img.example/book.jpg' });
  assert.equal(doc.recommendations.show_type, 160);
  assert.equal(doc.album.id, albumId);
  assert.equal(doc.album.description, '简介');
  assert.equal(doc.recommendations.items[0].title, '推荐作品');
  assert.doesNotMatch(JSON.stringify(doc), /private-session|secret=/);
  assert.deepEqual(calls.filter(([route]) => !route.includes('device_register')).map(([, q]) => q),
    ['metadata', 'metadata', 'metadata', 'metadata']);
  assert.ok(calls.filter(([route]) => route.includes('device_register')).every(([, q]) => q === undefined));
  calls.length = 0;
  showSeasons = false;
  const fallback = await readSeriesMetadata(request);
  assert.equal(fallback.related_works.seasons[1].series_id, next);
  assert.equal(fallback.album.description, '简介');
  assert.equal(calls.filter(([route]) => route.includes('/album_detail/')).length, 1);
  showAlbum = false;
  const missing = await readSeriesMetadata(request);
  assert.equal(missing.related_works, null);
  assert.equal(missing.album, null);
  const changed = await readSeriesMetadata({ ...request, previousRelations: doc,
    directory: { ...directory, related_album_id: '7711111111111111' } });
  assert.equal(changed.album, null);
  assert.equal(changed.related_works, null);
  assert.ok(missing.recommendations);
  showType = 401;
  const related = await readSeriesMetadata(request);
  assert.equal(related.recommendations.show_type, 401);
  assert.equal(related.recommendations.items[0].title, '推荐作品');
  label = '猜 你 喜 欢';
  const generic = await readSeriesMetadata({ ...request, previousRelations: {
    recommendations: { show_type: 160, cell_title: '猜你喜欢', items: [{ id: next }] } } });
  assert.equal(generic.recommendations, null);
  assert.equal(generic.novel.title, '原著');
  label = '更多好剧';
  const cleaned = await readSeriesMetadata({ ...request, previousRelations: {
    recommendations: { cell_title: '更多好剧', show_type: 401, items: [
      { id: '111', cell_title: '更多好剧' }, { id: '222', cell_title: '相关作品', show_type: 160 },
    ] } } });
  assert.equal(cleaned.recommendations.cell_title, '相关作品');
  assert.equal(cleaned.recommendations.show_type, 160);
  assert.deepEqual(cleaned.recommendations.items.map(row => row.id), ['222']);
  extra = [
    { show_type: 401, cell_name: '更多 好剧', video_data: [{ series_id: next, title: '通用推荐' }] },
    { show_type: 401, cell_name: '相关作品', cell_data: [
      { series_id: next, title: '完全不同的名字' }, { series_id: '999', title: '同名剧' },
    ] },
    { show_type: 160, cell_name: '猜你喜欢', video_data: [{ series_id: '123', title: '第一季' }] },
    { show_type: 160, cell_name: '相似 IP', video_data: [
      { series_id: next, title: '重复出现' }, { series_id_str: '888', title: '同名剧' },
    ], cell_data: [{ series_id: '777', title: '番外' }] },
  ];
  const multiple = await readSeriesMetadata(request);
  assert.deepEqual(multiple.recommendations.items.map(row => [row.id, row.title, row.cell_title]), [
    [next, '完全不同的名字', '相关作品'], ['999', '同名剧', '相关作品'],
    ['888', '同名剧', '相似 IP'], ['777', '番外', '相似 IP'],
  ]);
  assert.ok(!calls.some(([route]) => route.includes('/search/')));
});

test('optional SDK failures are isolated and cancellation is propagated', async () => {
  const calls = [];
  const provider = createOpenhongguoSource({ getClient: async () => ({
    seasons: async () => { throw new Error('not available'); },
    getAlbum: async id => { calls.push(id); return { id }; },
    seriesRecommend: async () => ({ items: [] }),
  }) });
  const result = await provider.relations(sid, { albumId });
  assert.equal(result.seasons, null);
  assert.equal(result.album.id, albumId);
  assert.equal(result.recommendations, null);
  await provider.relations(sid);
  await provider.relations(sid, { albumId: '0' });
  assert.deepEqual(calls, [albumId]);
  await assert.rejects(provider.relations(sid, { signal: AbortSignal.abort() }), { code: 'ERR_CANCELED' });
});
