const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadNative } = require('./hongguo-cancellation-fixture.cjs');

const media = 'https://v3-hgweb.qznovelvod.com/path/video.mp4?token=synthetic';

test('a legacy source order tries OpenHongGuo, App and public Web in order', async () => {
  for (const [expected, expectedCalls] of [
    ['openhongguo', ['openhongguo']],
    ['official', ['openhongguo', 'app']],
    ['web', ['openhongguo', 'app', 'oldApp', 'web']],
  ]) {
    const calls = [];
    const unavailable = () => { throw Object.assign(new Error('fixture has no model'), { code: 'MISSING_MODEL' }); };
    const axios = async () => {
      calls.push('web');
      return { status: 200, data: { base_resp: { StatusCode: 0 }, main_url: media } };
    };
    axios.post = async () => {
      calls.push('oldApp');
      return { status: 200, data: Buffer.from('{}') };
    };
    const native = loadNative({
      axios, sourceOrder: ['openhongguo', 'sdk', 'app', 'web'],
      openhongguoFetch: async () => {
        calls.push('openhongguo');
        if (expected === 'openhongguo') return { url: media, sourceProvider: expected };
        return unavailable();
      },
      appFetch: async () => {
        calls.push('app');
        if (expected === 'official') return { url: media, sourceProvider: expected };
        return unavailable();
      },
    });
    const result = await native.fetchPlayUrlSingle('11', '22');
    assert.equal(result.url, media);
    assert.equal(result.sourceProvider || result.source, expected);
    assert.deepEqual(calls, expectedCalls);
  }
});

test('Linux SDK supplies a validated source and skips explicit upstream restrictions', async () => {
  for (const [openFailure, appFailure, useSdk] of [
    [{ code: 'MISSING_MODEL' }, { status: 503 }, true],
    [{ code: 'MISSING_MODEL' }, { status: 429 }, false],
    [{ code: 'RATE_LIMITED' }, { status: 503 }, false],
    [{ code: 'HTTP_429' }, { status: 503 }, false],
    [{ code: 'AUTHENTICATION_REQUIRED' }, { status: 503 }, false],
    [{ code: 'MISSING_MODEL' }, { code: 'DEVICE_REGISTRATION_FAILED', registrationFailure: 'BUSINESS_REJECTED' }, false],
    [{ code: 'MISSING_MODEL' }, { code: 'DEVICE_REGISTRATION_FAILED', registrationFailure: 'NETWORK_ERROR' }, true],
  ]) {
    const calls = [];
    const axios = async () => {
      calls.push('web');
      return { status: 200, data: { base_resp: { StatusCode: 0 }, main_url: media } };
    };
    axios.post = async () => ({ status: 200, data: Buffer.from('{}') });
    const native = loadNative({
      axios, sourceOrder: ['openhongguo', 'app', 'web'],
      openhongguoFetch: async () => { throw Object.assign(new Error('fixture OpenHongGuo'), openFailure); },
      appFetch: async () => { throw Object.assign(new Error('fixture App'), appFailure); },
      linuxSdk: async (vid, options) => {
        calls.push('linux-sdk');
        assert.equal(vid, '7690125606729550872');
        assert.equal(options.contentType, '1001');
        return {
          model: { video_list: { one: { main_url: media, codec_type: 'h264', width: 1080, height: 1920 } } },
          userAgent: 'synthetic SDK',
        };
      },
    });
    const result = await native.fetchPlayUrlSingle('7690125606729550872', '22', { content_type: '1001' });
    assert.equal(result.url, media);
    assert.equal(result.sourceProvider || result.source, useSdk ? 'linux-sdk' : 'web');
    assert.deepEqual(calls, useSdk ? ['linux-sdk'] : ['web']);
  }
});

function fixture(payload, status = 200) {
  const calls = [];
  const native = loadNative({ axios: async config => {
    calls.push(config);
    return { status, headers: {}, data: payload };
  } });
  return { calls, native };
}

test('official public fallback supplies a complete 360p MP4 when App playback is empty', async () => {
  const f = fixture({ base_resp: { StatusCode: 0 }, main_url: media, url_expire: Math.floor(Date.now() / 1000) + 60 });
  const result = await f.native.fetchPublicFallbackPlayUrl('7690125606729550872', AbortSignal.timeout(5000));
  assert.equal(result.url, media);
  assert.equal(result.source, 'web');
  assert.equal(result.quality, '360p');
  assert.equal(result.width, 360);
  assert.equal(result.height, 640);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(new URL(f.calls[0].url).pathname, '/api/video/protected/fallback-play-info');
  assert.deepEqual(f.calls[0].data, { item_id: '7690125606729550872' });
  assert.equal(f.calls[0].maxRedirects, 0);
});

test('public fallback rejects expired, private, unsupported or failed responses', async () => {
  const expired = fixture({ base_resp: { StatusCode: 0 }, main_url: media, url_expire: 1 });
  assert.equal(await expired.native.fetchPublicFallbackPlayUrl('11', AbortSignal.timeout(5000)), null);

  const privateUrl = fixture({ base_resp: { StatusCode: 0 },
    main_url: 'https://127.0.0.1/private.mp4', url_expire: Math.floor(Date.now() / 1000) + 60 });
  assert.equal(await privateUrl.native.fetchPublicFallbackPlayUrl('11', AbortSignal.timeout(5000)), null);

  const unsupportedHost = fixture({ base_resp: { StatusCode: 0 },
    main_url: 'https://example.com/video.mp4', url_expire: Math.floor(Date.now() / 1000) + 60 });
  assert.equal(await unsupportedHost.native.fetchPublicFallbackPlayUrl('11', AbortSignal.timeout(5000)), null);

  const rejected = fixture({ error: 'public_fallback_unavailable' }, 403);
  await assert.rejects(rejected.native.fetchPublicFallbackPlayUrl('11', AbortSignal.timeout(5000)),
    { code: 'PUBLIC_ACCESS_LIMITED', upstreamCode: 'public_fallback_unavailable' });
});

test('a restricted public episode stops before the player-page fallback hides the reason', async () => {
  const f = fixture({ error: 'public_fallback_unavailable' }, 403);
  let failure;
  const result = await f.native.fetchPlayUrlFromWeb('11', '22', value => { failure = value; },
    AbortSignal.timeout(5000));
  assert.equal(result, null);
  assert.equal(failure.code, 'PUBLIC_ACCESS_LIMITED');
  assert.equal(f.calls.length, 1);
});

test('public directory survives anonymous and App failures, keeps opaque IDs and rejects unsafe or duplicate IDs', async t => {
  const hg = require('./hongguo');
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async () => ({}));
  const sid = '7621200213801176126';
  const token = 'v1_AbCdEfGh1234';
  const page = ids => 'window._ROUTER_DATA=' + JSON.stringify({ loaderData: { detail_page: {
    isSuccess: true, seriesDetail: { series_id: sid, episode_cnt: ids.length, vid_list: ids },
  } } }) + ';';
  const mockFailure = code => async () => { throw Object.assign(new Error(code), { code }); };
  t.mock.method(require('./openhongguo-source'), 'fetchEpisodeList', mockFailure('ANONYMOUS_LIMITED'));
  t.mock.method(require('./app-source'), 'fetchAppEpisodeList', mockFailure('EMPTY_RESPONSE'));
  t.mock.method(require('axios'), 'get', async () => ({ status: 200, data: page([token, '123456']) }));
  const directory = await hg.fetchEpisodeList(sid, { force: true });
  assert.deepEqual(directory.episodes.map(e => e.vid), [token, '123456']);
  const data = await require('./service-metadata').readSeriesMetadata({ source: 'hongguo', seriesId: sid, directory });
  assert.equal(data.episodes[0].episode_id, token);
  for (const ids of [[token, token], ['v1_short'], ['v1_abcdefgh/xyz'], ['v1_' + 'a'.repeat(129)]])
    assert.throws(() => hg.parseEpisodeListHtml(page(ids), sid), /官网分集数据异常/);
});

test('a web token only uses the public playback provider', async () => {
  const calls = [];
  const native = loadNative({
    axios: async () => { calls.push('web'); return { status: 200, data: { base_resp: { StatusCode: 0 }, main_url: media } }; },
    appFetch: async () => calls.push('app'), openhongguoFetch: async () => calls.push('sdk'),
  });
  await native.fetchPlayUrlSingle('v1_AbCdEfGh1234', '7621200213801176126');
  assert.deepEqual(calls, ['web']);
});
