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
  let episodeCount = 2;
  axios.defaults.adapter = async config => {
    const url = new URL(config.url);
    const route = url.pathname;
    calls.push([route, config.hgQueue]);
    let payload;
    if (route.includes('device_register')) payload = { new_user: 1, device_id_str: '7100000000000001', install_id_str: '7100000000000002' };
    else if (route.includes('/video_detail/')) payload = { code: 0, data: { video_data: {
      series_id: sid, series_title: '第一季', related_album_id: albumId, is_multi_season: true,
      episode_cnt: episodeCount, series_play_cnt: 1234, digg_cnt: 0,
      video_list: [1, 2].map(index => ({ series_id: sid, vid: String(7609630308928867400n + BigInt(index)),
        vid_index: index, title: '第' + index + '集', comment_count: 42, digged_count: 0, disable_play: index === 2 })),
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
  assert.equal(doc.related_works.id, albumId);
  assert.ok(!Object.hasOwn(doc, 'album'));
  assert.equal(doc.related_works.description, '简介');
  assert.equal(doc.recommendations.items[0].title, '推荐作品');
  assert.doesNotMatch(JSON.stringify(doc), /private-session|secret=/);
  assert.deepEqual(calls.filter(([route]) => !route.includes('device_register')).map(([, q]) => q),
    ['metadata', 'metadata', 'metadata', 'metadata']);
  assert.ok(calls.filter(([route]) => route.includes('device_register')).every(([, q]) => q === undefined));
  calls.length = 0;
  showSeasons = false;
  const fallback = await readSeriesMetadata(request);
  assert.equal(fallback.related_works.seasons[1].series_id, next);
  assert.equal(fallback.related_works.description, '简介');
  assert.equal(calls.filter(([route]) => route.includes('/album_detail/')).length, 1);
  showAlbum = false;
  const missing = await readSeriesMetadata(request);
  assert.equal(missing.related_works, null);
  assert.ok(!Object.hasOwn(missing, 'album'));
  const changed = await readSeriesMetadata({ ...request, previousRelations: doc,
    directory: { ...directory, related_album_id: '7711111111111111' } });
  assert.ok(!Object.hasOwn(changed, 'album'));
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
      { series_id: sid, title: '本剧' }, { series_id: next, title: '完全不同的名字' }, { series_id: '999', title: '同名剧' },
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

  calls.length = 0;
  showAlbum = showSeasons = true;
  const complete = await readSeriesMetadata({ source: 'hongguo', seriesId: sid, refresh: true });
  assert.deepEqual(complete.episodes.map(row => [row.index, row.episode_id, row.locked]),
    [[1, '7609630308928867401', false], [2, '7609630308928867402', true]]);
  assert.equal(complete.public.play_count, 1234);
  assert.equal(complete.public.like_count, 0);
  assert.equal(complete.novel.title, '原著');
  assert.equal(complete.related_works.id, albumId);
  assert.deepEqual(calls.filter(([route]) => route.includes('/video_detail/')), [['/novel/player/video_detail/v1/', 'metadata']]);
  assert.ok(!calls.some(([route]) => route.includes('multi_video_detail')));
  calls.length = 0;
  episodeCount = 80;
  await assert.rejects(require('./openhongguo-source').fetchEpisodeList(sid));
  assert.deepEqual(calls.filter(([route]) => route.includes('video_detail')).map(([, queue]) => queue),
    [undefined, undefined]);
});

test('optional SDK failures are isolated and cancellation is propagated', async () => {
  const calls = [];
  let recommended = 0;
  const provider = createOpenhongguoSource({ getClient: async () => ({
    seasons: async () => { throw new Error('not available'); },
    getAlbum: async id => { calls.push(id); return { id }; },
    seriesRecommend: async () => { recommended++; return { items: [] }; },
  }) });
  const result = await provider.relations(sid, { albumId });
  assert.equal(result.seasons, null);
  assert.equal(result.album.id, albumId);
  assert.equal(result.recommendations, null);
  await provider.relations(sid, { includeRecommendations: false });
  assert.equal(recommended, 1);
  await provider.relations(sid, { albumId: '0' });
  assert.deepEqual(calls, [albumId]);
  await assert.rejects(provider.relations(sid, { signal: AbortSignal.abort() }), { code: 'ERR_CANCELED' });
});

test('programme recommendations follow the official related works order and retain the verified list on a partial refresh', async t => {
  const id = '7621200213801176126';
  const initial = [
    { series_id: '7628202881140657177', series_name: '万妖图录传第二季', episode_right_text: '共53集', tags: ['玄幻', '时空穿梭'] },
    { series_id: '7633436713011907608', series_name: '万妖图录传第三季', episode_right_text: '共58集' },
  ];
  const additional = { series_id: '7626703075843001369', series_name: '镇魔少女', episode_right_text: '共89集',
    series_cover: 'https://img.example/related.jpg?tracking=1', tags: ['反转', '历史玄幻'] };
  const requests = [];
  let fail = false;
  let more = true;
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async () => ({
    recommendations: { cell_title: '相似 IP', show_type: 160, items: [{ id: '777', title: 'SDK 作品', show_type: 160 }] },
  }));
  t.mock.method(axios, 'get', async (url, options) => {
    const route = new URL(url);
    if (route.pathname === '/api/detail/related-works') {
      requests.push(route.searchParams.get('exclude_ids'));
      assert.equal(route.searchParams.get('series_id'), id);
      assert.equal(options.hgQueue, 'metadata');
      assert.equal(options.maxRedirects, 0);
      if (fail) throw new Error('fixture secondary response unavailable');
      return { data: JSON.stringify({ hasMoreRelatedDramas: false, relatedDramas: [initial[0], additional, { series_id: id, series_name: '本剧' }] }) };
    }
    assert.equal(route.pathname, '/detail');
    const encode = value => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const router = JSON.stringify({ loaderData: { detail_page: { seriesDetail: { series_id: id, series_name: '万妖图录传第一季' } } } });
    const unrelated = encode(JSON.stringify(['detail_page', 'youMayLike', { relatedDramas: [{ series_id: '888', series_name: '猜你喜欢' }] }]));
    const related = encode(JSON.stringify(['detail_page', 'recommendations', JSON.stringify({ relatedDramas: initial, hasMoreRelatedDramas: more })]));
    return { data: `<script>window._ROUTER_DATA=${router};</script><script data-fn-name="r" data-fn-args="${unrelated}"></script>` +
      `<script data-fn-name="r" data-fn-args="${related}"></script>` };
  });
  const request = { source: 'hongguo', seriesId: id, directory: { ...directory, series_id: id }, refresh: true };
  const doc = await readSeriesMetadata(request);
  assert.deepEqual(requests, [initial.map(row => row.series_id).join(',')]);
  assert.deepEqual(doc.recommendations.items.map(row => row.id), [...initial.map(row => row.series_id), additional.series_id]);
  assert.equal(doc.recommendations.items[2].episode_count, 89);
  assert.deepEqual(doc.recommendations.items[2].tags, additional.tags);
  assert.equal(doc.recommendations.items[2].cover_url, 'https://img.example/related.jpg');
  assert.equal(doc.related_works, null);
  fail = true;
  const partial = await readSeriesMetadata({ ...request, previousRelations: doc });
  assert.deepEqual(partial.recommendations.items.map(row => row.id), [...doc.recommendations.items.map(row => row.id), '777']);
  more = false;
  const short = await readSeriesMetadata({ ...request, previousRelations: doc });
  assert.deepEqual(short.recommendations.items.map(row => row.id), initial.map(row => row.series_id));
  assert.equal(requests.length, 2);
});

test('official works merge by programme ID, including legacy snapshots and separate official groups', async t => {
  const extra = '7609630308928867355';
  const season = { id: albumId, title: '系列', seasons: [
    { series_id: sid, index: 1, title: '第一季', episode_count: 0 }, { series_id: next, index: 2 },
  ] };
  const album = { id: albumId, description: '简介', cover_url: 'https://img.example/cover.jpg?tracking=1',
    seasons: [{ series_id: sid, index: 3, episode_count: 4 }, { series_id: extra, index: 4 }] };
  let result = { seasons: season, album, albumId };
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async () => result);
  t.mock.method(axios, 'get', async () => ({ data: 'window._ROUTER_DATA=' + JSON.stringify({
    loaderData: { detail_page: { seriesDetail: { series_id: sid } } },
  }) }));
  const read = previousRelations => readSeriesMetadata({ source: 'hongguo', seriesId: sid, directory, refresh: true, previousRelations });
  const doc = await read();
  assert.equal(doc.related_works.description, '简介');
  assert.equal(doc.related_works.cover_url, 'https://img.example/cover.jpg');
  assert.equal(doc.related_works.season_count, 3);
  assert.equal(doc.related_works.seasons[0].episode_count, 0);
  assert.deepEqual(doc.related_works.seasons.map(x => x.series_id), [sid, next, extra]);
  assert.ok(!Object.hasOwn(doc, 'album'));
  result = { albumId };
  const old = await read({ related_works: season, album });
  assert.deepEqual(old.related_works, doc.related_works);
  result = { seasons: season, albumId };
  assert.deepEqual((await read(doc)).related_works, doc.related_works);
  result = { seasons: { ...season, id: '888' }, albumId, album };
  const separate = await read();
  assert.deepEqual(separate.related_works.groups.map(g => g.id), ['888', albumId]);
  assert.deepEqual(separate.related_works.groups.map(g => g.members[0].index), [1, 3]);
  assert.equal(separate.related_works.seasons.length, 3);
  result = { albumId };
  assert.deepEqual((await read(separate)).related_works, separate.related_works);
  result = { albumId: '999' };
  assert.equal((await read(separate)).related_works, null);
  result = { albumId, album: { ...album, id: '777' } };
  assert.equal((await read()).related_works, null);
  result = { albumId, album: { ...album, seasons: [{ series_id: extra }] } };
  assert.equal((await read()).related_works, null);
});

test('official membership takes precedence over web, SDK and saved recommendations by ID alone', async t => {
  const extra = '7609630308928867355';
  const group = id => ({ id: albumId, seasons: [{ series_id: sid }, { series_id: id }] });
  const works = { seasons: group(next), album: group(extra), albumId };
  let result = works;
  let ids = ['333', next, extra, '111'];
  let complete = true;
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async () => result);
  t.mock.method(axios, 'get', async () => ({ data: 'window._ROUTER_DATA=' + JSON.stringify({
    loaderData: { detail_page: { seriesDetail: { series_id: sid }, recommendations: {
      relatedDramas: ids.map(series_id => ({ series_id, series_name: '同名剧' })),
      hasMoreRelatedDramas: complete ? false : undefined,
    } } },
  }) }));
  const read = previousRelations => readSeriesMetadata({ source: 'hongguo', seriesId: sid, directory, refresh: true, previousRelations });
  const doc = await read();
  assert.deepEqual(doc.related_works.seasons.map(row => row.series_id), [sid, next, extra]);
  assert.deepEqual(doc.recommendations.items.map(row => row.id), ['333', '111']);
  ids = [next, extra];
  assert.deepEqual((await read(doc)).recommendations.items, []);
  complete = false;
  result = { recommendations: { items: [{ id: extra }, { id: '444' }] } };
  const prior = { ...doc, recommendations: { ...doc.recommendations, items: [{ id: next }, ...doc.recommendations.items] } };
  assert.deepEqual((await read(prior)).recommendations.items.map(row => row.id), ['333', '111', '444']);
  assert.equal(prior.recommendations.items.length, 3);
  assert.deepEqual((await read()).recommendations.items.map(row => row.id), [next, extra, '444']);
});

test('only explicit end suppresses SDK recommendations, including a confirmed empty list', async t => {
  const flags = [], exclude = [];
  const card = series_id => ({ series_id, series_name: '作品' });
  let first, pages;
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async (_, options) => {
    flags.push(options.includeRecommendations);
    return { recommendations: { items: [{ id: '999', title: '推荐' }] } };
  });
  t.mock.method(axios, 'get', async url => {
    const link = new URL(url);
    if (link.pathname === '/api/detail/related-works') {
      exclude.push(link.searchParams.get('exclude_ids'));
      return { data: pages.shift() };
    }
    return { data: 'window._ROUTER_DATA=' + JSON.stringify({
      loaderData: { detail_page: { seriesDetail: { series_id: sid }, recommendations: first } },
    }) };
  });
  async function read(rows, more, ...rest) {
    first = { relatedDramas: rows.map(card), hasMoreRelatedDramas: more };
    pages = rest;
    const doc = await readSeriesMetadata({ source: 'hongguo', seriesId: sid, directory, refresh: true });
    return doc.recommendations.items.map(row => row.id);
  }
  assert.deepEqual(await read([], false), []);
  assert.deepEqual(await read(['1'], true, { relatedDramas: [card('2')], hasMoreRelatedDramas: true },
    { relatedDramas: [card('3')], hasMoreRelatedDramas: false }), ['1', '2', '3']);
  assert.deepEqual(exclude, ['1', '1,2']);
  assert.deepEqual(await read(['1'], true, { relatedDramas: [card('2')] }), ['1', '2', '999']);
  assert.deepEqual(await read(['1'], true, { relatedDramas: [card('1')], hasMoreRelatedDramas: true }), ['1', '999']);
  assert.deepEqual(await read(['1', 'bad'], false), ['1', '999']);
  assert.deepEqual(flags, [false, false, true, true, true]);
  assert.equal(exclude.length, 4);
});
