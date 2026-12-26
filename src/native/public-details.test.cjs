const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { fetchPublicDetails, parsePublicDetails } = require('./public-details');

const SID = '7503745441910017049';
const VID = '7503780574541122622';
const html = (seriesId = SID, vid = '') => {
  const reviews = { total_count: '15536', reviews: Array.from({ length: 1200 }, (_, i) =>
    ({ content: `评${i}`, user_name: `u${i}`, create_time: '123', digg_count: '2', rating: 5 })) };
  return `window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail: {
    seriesDetail: { series_id: seriesId }, vid, seriesSocialInfo: { reviews }, episodeSocialInfo: { reviews },
  } } })};`;
};

test('公开详情默认仍为50条，导出可取1000条，不改字段协议和身份校验', () => {
  const small = parsePublicDetails(html(SID, VID), SID, VID);
  assert.equal(small.reviews.items.length, 50);
  assert.equal(small.episode_reviews.items.length, 50);
  const big = parsePublicDetails(html(SID, VID), SID, VID, { reviewsLimit: 1000 });
  assert.equal(big.reviews.items.length, 1000);
  assert.equal(big.episode_reviews.items.length, 1000);
  assert.equal(big.reviews.total, 15536);
  assert.deepEqual(big.reviews.items[0], { author: 'u0', avatar: '', content: '评0', created_at: 123000, likes: 2, rating: 5 });
  assert.throws(() => parsePublicDetails(html(), '1234567'), /剧集不匹配/);
  assert.throws(() => parsePublicDetails(html(SID, VID), SID, '1234567'), /分集不匹配/);
});

test('reads the current official cast, ranking, release and accessibility fields', () => {
  const details = { series_id: SID, episode_cnt: 71, accessible_episode_cnt: 5, record_number: '备案示例',
    season_info: { series_group_id: '7600000000000000001' }, tags: Array.from({ length: 13 }, (_, index) => `标签${index}`),
    celebrities: [{ nickname: '演员甲', sub_title: '演员资料', celebrity_id: '7600000000000000002', avatar: 'https://img.example/cast' }] };
  const social = { rank_label: '真人剧热播榜 No.4', hot_score_data: { score: 1234, text: '1234热度' } };
  const data = parsePublicDetails(`window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail: {
    seriesDetail: details, seriesSocialInfo: social,
  } } })}`, SID);
  assert.equal(data.tags.length, 13);
  assert.equal(data.web_accessible_episodes, 5);
  assert.equal(data.record_number, '备案示例');
  assert.equal(data.series_group_id, '7600000000000000001');
  assert.equal(data.rank_label, '真人剧热播榜 No.4');
  assert.deepEqual(data.heat, { score: 1234, text: '1234热度' });
  assert.deepEqual(data.cast[0], { name: '演员甲', role: '', subtitle: '演员资料', id: '7600000000000000002', avatar: 'https://img.example/cast' });
});

test('50与1000条缓存独立，同上限并发去重，失败后可重新请求', async t => {
  let calls = 0;
  let fail = false;
  t.mock.method(axios, 'get', async (url, options) => {
    calls++;
    assert.equal(options.hgQueue, 'metadata');
    if (fail) throw new Error('offline');
    return { data: html(new URL(url).searchParams.get('series_id')) };
  });
  const small = await fetchPublicDetails(SID);
  assert.equal(small.reviews.items.length, 50);
  const [a, b] = await Promise.all([
    fetchPublicDetails(SID, '', { reviewsLimit: 1000 }), fetchPublicDetails(SID, '', { reviewsLimit: 1000 }),
  ]);
  assert.equal(a.reviews.items.length, 1000);
  assert.deepEqual(b, a);
  assert.equal(calls, 2);
  assert.equal((await fetchPublicDetails(SID)).reviews.items.length, 50);
  assert.equal(calls, 2);
  const other = '7503745441910017050';
  fail = true;
  assert.equal((await fetchPublicDetails(other, '', { reviewsLimit: 1000 })).success, false);
  fail = false;
  assert.equal((await fetchPublicDetails(other, '', { reviewsLimit: 1000 })).reviews.items.length, 1000);
  assert.equal(calls, 4);
});

test('HTTP 200 with a soft 404 uses only the same series player and validates its identity', async t => {
  const seriesId = '7710227108533898265';
  const calls = [];
  let responseId = seriesId;
  let status = 200;
  t.mock.method(axios, 'get', async (url, options) => {
    assert.equal(options.hgQueue, 'metadata');
    const route = new URL(url);
    calls.push(route.pathname);
    assert.equal(route.origin, 'https://hongguoduanju.com');
    if (route.pathname === '/detail') {
      if (status !== 200) throw { response: { status } };
      return { data: '<!doctype html><title>404</title>' };
    }
    assert.equal(route.pathname, `/player/${seriesId}`);
    return { data: `window._ROUTER_DATA=${JSON.stringify({ loaderData: { 'player_(series_id)/page': {
      seriesDetail: { series_id: responseId, series_name: '样本', episode_cnt: 1, vid_list: [VID] },
    } } })}` };
  });
  const success = await fetchPublicDetails(seriesId, '', { withDirectory: true });
  assert.equal(success.success, true);
  assert.equal(success.directory.complete, true);
  assert.equal(success.directory.episodes[0].vid, VID);
  assert.equal(success.sourceUrl, `https://hongguoduanju.com/player/${seriesId}`);
  responseId = SID;
  const invalid = await fetchPublicDetails(seriesId, '', { fresh: true });
  assert.equal(invalid.code, 'PUBLIC_DETAILS_INVALID');
  assert.equal(invalid.retryable, false);
  status = 429;
  assert.equal((await fetchPublicDetails(seriesId, '', { fresh: true })).http_status, 429);
  assert.deepEqual(calls, ['/detail', `/player/${seriesId}`, '/detail', `/player/${seriesId}`, '/detail']);
});

test('series redirects only follow a verified same-programme player once', async t => {
  const origin = 'https://hongguoduanju.com', base = `/player/${SID}`;
  const calls = [];
  let status = 301, location = origin + base, page = html(), loop = false;
  t.mock.method(axios, 'get', async (url, options) => {
    calls.push(url);
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.hgQueue, 'metadata');
    if (url.includes('/detail?') || loop) throw { response: { status, headers: { location } } };
    return { data: page };
  });
  const read = () => fetchPublicDetails(SID, '', { fresh: true, reviewsLimit: 2 });
  const result = await read();
  assert.equal(result.sourceUrl, origin + base);
  assert.equal(result.reviews.items.length, 2);
  assert.equal(result.episode_id, null);
  status = 302;
  location = base + '/' + VID + '?tracking=ignore';
  page = html(SID, VID);
  assert.equal((await read()).success, true);
  assert.equal(calls.at(-1), origin + base + '/' + VID);
  page = html(SID, '123456');
  assert.equal((await read()).retryable, false);
  page = html('123456', VID);
  assert.equal((await read()).code, 'PUBLIC_DETAILS_INVALID');
  for (location of [undefined, '//example.org' + base, 'https://user@hongguoduanju.com' + base,
    '/player/123456', base + '/bad', base + '/' + VID + '/more', base + '?pc_locked_episode=' + VID]) {
    calls.length = 0;
    assert.equal((await read()).http_status, 302);
    assert.equal(calls.length, 1);
  }
  calls.length = 0;
  loop = true;
  location = base;
  assert.equal((await read()).http_status, 302);
  assert.equal(calls.length, 2);
});

test('router data lacking valid programme details uses the player, but a wrong programme does not', async t => {
  const seriesId = '7710227108533898266';
  const routerPage = detail => `window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail } })}`;
  for (const detail of [{}, { seriesDetail: null }, { seriesDetail: {} }, { seriesDetail: { series_id: 'invalid' } }]) {
    assert.throws(() => parsePublicDetails(routerPage(detail), seriesId), { code: 'ROUTER_DATA_MISSING' });
  }
  let primary = routerPage({ seriesDetail: {} });
  const calls = [];
  t.mock.method(axios, 'get', async url => {
    const route = new URL(url).pathname;
    calls.push(route);
    return { data: route === '/detail' ? primary : html(seriesId) };
  });
  const result = await fetchPublicDetails(seriesId);
  assert.equal(result.success, true);
  assert.equal(result.reviews.items.length, 50);
  assert.deepEqual(calls, ['/detail', `/player/${seriesId}`]);
  calls.length = 0;
  for (const wrongPage of [html(SID), routerPage({ series_id: SID, seriesDetail: null })]) {
    primary = wrongPage;
    const wrong = await fetchPublicDetails(seriesId, '', { fresh: true });
    assert.equal(wrong.success, false);
    assert.equal(wrong.retryable, false);
  }
  assert.deepEqual(calls, ['/detail', '/detail']);
  assert.throws(() => parsePublicDetails(html(seriesId, '1234567'), seriesId, VID), /分集不匹配/);
  assert.throws(() => parsePublicDetails(routerPage({ vid: '1234567' }), seriesId, VID), /分集不匹配/);
});

test('同源同剧锁集跳转明确不可获取，不跟随或返回其他分集评论', async t => {
  t.mock.method(axios, 'get', async (url, options) => {
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.hgQueue, 'discussion');
    throw { response: { status: 302, headers: { location: `/player/${SID}/1234567?pc_locked_episode=${VID}` } } };
  });
  const result = await fetchPublicDetails(SID, VID);
  assert.equal(result.success, false);
  assert.equal(result.code, 'EPISODE_COMMENTS_UNAVAILABLE');
  assert.equal(result.source_limited, true);
  assert.equal(result.items, undefined);
  assert.match(result.error, /未开放/);
});

test('跨站跨剧与普通跳转、HTTP错误和超时不误报来源未开放', async t => {
  const locations = [
    `https://example.com/player/${SID}/1234567?pc_locked_episode=${VID}`,
    `/player/1234567/1234567?pc_locked_episode=${VID}`,
    `/player/${SID}/1234567`,
    `/player/${SID}/1234567?pc_locked_episode=1234567`,
    `/detail?series_id=${SID}&pc_locked_episode=${VID}`,
    `https://user:pass@hongguoduanju.com/player/${SID}/1234567?pc_locked_episode=${VID}`,
    'http://[invalid',
  ];
  let failure;
  t.mock.method(axios, 'get', async () => { throw failure; });
  for (const location of locations) {
    failure = { response: { status: 302, headers: { location } } };
    const result = await fetchPublicDetails(SID, VID);
    assert.equal(result.success, false);
    assert.equal(result.code, 'PUBLIC_DETAILS_HTTP', location);
    assert.equal(result.http_status, 302);
    assert.equal(result.source_limited, undefined);
  }
  for (const status of [404, 503]) {
    failure = { response: { status, headers: { location: `/player/${SID}/1234567?pc_locked_episode=${VID}` } } };
    const result = await fetchPublicDetails(SID, VID);
    assert.equal(result.code, 'PUBLIC_DETAILS_HTTP');
    assert.equal(result.http_status, status);
    assert.equal(result.retryable, status === 503);
  }
  failure = { code: 'ECONNABORTED' };
  assert.equal((await fetchPublicDetails(SID, VID)).code, 'PUBLIC_DETAILS_TIMEOUT');
  failure = { code: 'ENOTFOUND', message: 'raw proxy credential' };
  const unavailable = await fetchPublicDetails(SID, VID);
  assert.equal(unavailable.network_failure, 'DNS');
  assert.doesNotMatch(unavailable.error, /raw proxy credential/);
});

test('旧分集地址 404 且播放器目录故障时，从同剧详情页恢复评论', async t => {
  const seriesId = '7503745441910017051', playerId = 'v1_public_fixture';
  const calls = [];
  t.mock.method(axios, 'get', async url => {
    const route = new URL(url);
    calls.push(route.pathname);
    if (route.pathname.endsWith(`/${VID}`)) throw { response: { status: 404 } };
    if (route.pathname === `/player/${seriesId}`) throw { response: { status: 503 } };
    if (route.pathname === '/detail') return { data: `window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail_page: {
      isSuccess: true, series_id: seriesId, seriesDetail: { series_id: seriesId, accessible_episode_cnt: 1, vid_list: [playerId] },
    } } })};` };
    assert.equal(route.pathname, `/player/${seriesId}/${playerId}`);
    return { data: html(seriesId, playerId) };
  });
  const result = await fetchPublicDetails(seriesId, VID, { episodeIndex: 1 });
  assert.equal(result.success, true);
  assert.equal(result.episode_id, VID);
  assert.equal(result.episode_reviews.total, 15536);
  assert.deepEqual(calls, [`/player/${seriesId}/${VID}`, `/player/${seriesId}`, '/detail', `/player/${seriesId}/${playerId}`]);
});

test('从官网可播集数识别限制，缺少评论字段时保留已返回的点赞', async t => {
  const seriesId = '7503745441910017052';
  t.mock.method(axios, 'get', async url => {
    const route = new URL(url).pathname;
    if (route.endsWith(`/${VID}`)) throw { response: { status: 404 } };
    assert.equal(route, `/player/${seriesId}`);
    return { data: `window._ROUTER_DATA=${JSON.stringify({ loaderData: { 'player_(series_id)/page': {
      seriesDetail: { series_id: seriesId, accessible_episode_cnt: 1, vid_list: ['v1_public_fixture'] },
    } } })};` };
  });
  const result = await fetchPublicDetails(seriesId, VID, { episodeIndex: 2 });
  assert.equal(result.code, 'EPISODE_COMMENTS_UNAVAILABLE');
  assert.equal(result.source_limited, true);
  const likesOnly = parsePublicDetails(`window._ROUTER_DATA=${JSON.stringify({ loaderData: { detail: {
    vid: VID, seriesDetail: { series_id: seriesId }, episodeSocialInfo: { episode_like_count: 7 },
  } } })};`, seriesId, VID);
  assert.equal(likesOnly.episode_reviews, null);
  assert.equal(likesOnly.episode_like_count, 7);
});
