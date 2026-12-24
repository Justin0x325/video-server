// SPDX-License-Identifier: GPL-3.0-only
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fromSources, seriesFields } = require('./source-order');
const sdk = require('./openhongguo-source');
const { categoryPage, sdkPage } = require('./hongguo-discovery');
const { fetchDanmaku } = require('./danmaku');

test('only transient failures fall through, anonymous restriction skips the other App client', async () => {
  const calls = [];
  const providers = {
    openhongguo() { calls.push('sdk'); throw new Error('network'); },
    app() { calls.push('app'); return 1; },
    web() { calls.push('web'); return 2; },
  };
  assert.equal(await fromSources('search', providers), 1);
  assert.deepEqual(calls, ['sdk', 'app']);
  for (const code of ['RATE_LIMITED', 'UPSTREAM_RATE_LIMITED', 'BUSINESS_REJECTED',
    'SECURITY_BLOCKED', 'VIDEO_DETAIL_EPISODE_MISMATCH', 'ERR_CANCELED']) {
    providers.openhongguo = () => { throw Object.assign(new Error(), { code }); };
    await assert.rejects(fromSources('search', providers), { code });
  }
  providers.openhongguo = () => { throw Object.assign(new Error(), { code: 'ANONYMOUS_LIMITED' }); };
  assert.equal(await fromSources('search', providers), 2);
  assert.deepEqual(calls, ['sdk', 'app', 'web']);
  assert.equal(await fromSources('ranking', providers), 2);
  assert.equal(await fromSources('comments', providers), 1);
});

test('SDK anonymous cooldown is local to the affected capability', async () => {
  let calls = 0;
  const sdk = require('./openhongguo-source').createOpenhongguoSource({ getClient: async () => ({}) });
  const fail = () => { calls++; throw Object.assign(new Error(), { code: 'ANONYMOUS_LIMITED' }); };
  await assert.rejects(sdk.query(fail, { scope: 'search' }), { code: 'ANONYMOUS_LIMITED' });
  await assert.rejects(sdk.query(fail, { scope: 'search' }), { cooldown: true });
  assert.equal(calls, 1);
  assert.equal(await sdk.query(async () => 42, { scope: 'filter' }), 42);
});

test('series field selection preserves zero, web reviews and cover fallback', () => {
  const web = { title: '官网', reviews: { total: 12 }, cover_url: 'web', like_count: 19 };
  const input = { source: 'openhongguo', series_title: '剧名', like_count: 0, cover: '', play_count: 3 };
  assert.deepEqual(seriesFields(input, web, String), { ...web, title: '剧名', like_count: 0, play_count: 3 });
  assert.equal(seriesFields({ source: 'app', cover: 'app' }, web, String).cover_url, 'web');
});

test('category continuation survives serialization and never changes provider on page two', async t => {
  const options = { category: 'real-drama', page: 1, genre: 'cate-12', scan: {}, browse: assert.fail };
  t.mock.method(sdk, 'filterPanel', async () => [{ key: 'category_dim_theme', options: [{ name: '古装', value: 'cate_12' }] }]);
  const cursors = [];
  t.mock.method(sdk, 'filter', async (selection, cursor) => {
    assert.deepEqual(selection.category_dim_theme, ['cate_12']);
    cursors.push(cursor);
    return { items: [{ id: '7710503618658454553', title: '标题' }], has_more: true, cursor: 'next' };
  });
  const first = await categoryPage(options);
  assert.equal(first.genres[0].slug, 'cate-12');
  const scan = JSON.parse(JSON.stringify({ continuation: first.continuation }));
  await assert.rejects(categoryPage({ ...options, page: 2, scan }), /游标/);
  assert.deepEqual(cursors, [undefined, 'next']);
  for (const other of [{ ranking: true, genre: '' }, { genre: 'old-web-theme' }])
    assert.equal(await categoryPage({ ...options, ...other, browse: id => id }), 'web');
  assert.throws(() => sdkPage({ items: [{ id: 42, title: '失真' }], has_more: false }), /标识/);
});

test('category rejects a wrong fallback page without relabelling it', async () => {
  await assert.rejects(categoryPage({ category: 'real-drama', page: 2, scan: {},
    browse: async () => ({ success: true, page: 1, results: [] }) }), /错误的目录页/);
});

test('SDK danmaku resumes the saved cursor after interruption without replaying page one', async t => {
  const cursors = [];
  t.mock.method(sdk, 'danmakuPage', async (sid, vid, cursor) => {
    cursors.push(cursor);
    if (cursors.length === 2) throw new Error('network');
    const start = cursor ? 30000 : 0;
    return { start_ms: cursor ? start + 1 : start, end_ms: start + 30000, has_more: !cursor, cursor: cursor ? null : 'next',
      total: 2, items: [{ offset_ms: start + 1000, id: cursor ? '2' : '1', text: '弹幕' }] };
  });
  let saved;
  const request = { seriesId: '7710503618658454553', vid: '7710505458045291545',
    checkpoint(value) { saved = structuredClone(value); } };
  assert.equal((await fetchDanmaku(request)).stop_reason, 'request_error');
  assert.equal(saved.provider, 'openhongguo');
  const result = await fetchDanmaku({ ...request, resume: saved });
  assert.deepEqual(cursors, [undefined, 'next', 'next']);
  assert.equal(result.stop_reason, 'source_end');
  assert.deepEqual(result.items.map(x => x.time), [1, 31]);
  assert.equal(result.source_total, 2);
});

test('only SDK final discussion request consumes discussion quota', async () => {
  const queues = [];
  const transport = sdk.axiosTransport({ request: async config => {
    queues.push(config.hgQueue);
    return { status: 200, data: Buffer.from('{}') };
  } });
  for (const path of ['player/video_detail/v1/', 'commentapi/comment/list/vid/v1/'])
    await transport({ url: 'https://example.org/novel/' + path });
  assert.deepEqual(queues, [undefined, 'discussion']);
});

test('episode statistics use a verified player page only when SDK statistics are absent', async t => {
  const { readEpisodeMetadata } = require('./service-metadata');
  const sid = '7710503618658454553', vid = '7710505458045291545';
  const episode = { series_id: sid, vid, vid_index: 1, like_count: null, comment_count: null };
  const request = { source: 'hongguo', seriesId: sid, episodeId: vid, episode, force: true };
  let player = vid;
  t.mock.method(require('axios'), 'get', async () => ({ data: 'window._ROUTER_DATA=' + JSON.stringify({
    loaderData: { player: { vid: player, seriesDetail: { series_id: sid },
      episodeSocialInfo: { episode_like_count: 0, reviews: { total_count: 42 } } } },
  }) }));
  assert.deepEqual((await readEpisodeMetadata(request)).public,
    { status: 'available', source: 'web', like_count: 0, comment_count: 42 });
  player = '7710505458045291546';
  await assert.rejects(readEpisodeMetadata(request), { code: 'PUBLIC_DETAILS_INVALID' });
});

test('App directory fallback preserves 64-bit IDs and rejects foreign episodes before web fallback', async t => {
  const hg = require('./hongguo');
  const sid = '7710503618658454553', vid = '7710505458045291545';
  t.mock.method(sdk, 'fetchEpisodeList', async () => { throw new Error('timeout'); });
  let owner = sid;
  const queues = [];
  t.mock.method(require('axios'), 'post', async (_url, _body, config) => {
    queues.push(config.hgQueue);
    const video_data = { series_id: sid, series_title: '标题', episode_cnt: 1,
      video_list: [{ vid, vid_index: 1, series_id: owner }] };
    const json = JSON.stringify({ code: 0, data: { [sid]: { video_data } } }).replace('"' + vid + '"', vid);
    return { status: 200, data: Buffer.from(json) };
  });
  const read = metadata => hg.fetchEpisodeList(sid, { force: true, metadata });
  const result = await read(true);
  assert.equal(result.episodes[0].vid, vid);
  assert.equal(result.source, 'app');
  owner = '7710503618658454554';
  await assert.rejects(read(false), { code: 'VIDEO_DETAIL_EPISODE_MISMATCH' });
  assert.deepEqual(queues, ['metadata', undefined]);
});
