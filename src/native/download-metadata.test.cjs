const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { exportDownloadMetadata } = require('./download-metadata');
const { fetchEpisodeComments } = require('./danmaku');

test('exports a shared series document and per-episode metadata, and retries only missing data', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let seriesRequests = 0;
  let commentsRequests = 0;
  let failDanmaku = true;
  const fetchers = {
    async publicDetails(_seriesId, vid) {
      if (vid) {
        commentsRequests++;
        return { success: true, episode_like_count: 12,
          episode_reviews: { total: 82, items: [{ author: '公开用户', content: '评论', likes: 3 }] } };
      }
      seriesRequests++;
      return { success: true, title: '样本', rating: 8.8, rating_count: 20, favorite_count: 47,
        like_count: 90, reviews: { total: 30, items: [{ content: '剧评', avatar: 'https://example.com/a?token=hidden' }] } };
    },
    async danmaku({ vid }) {
      if (failDanmaku && vid === '7654321') return { success: false };
      return { success: true, total: 1, items: [{ text: '弹幕', time: 4.5 }] };
    },
  };
  const input = (vid, n) => ({ savePath: path.join(folder, 'E' + n + '.mp4'),
    episode: { series_id: '1234567', vid, vid_index: n }, quality: '720p', check() {}, fetchers });
  const read = async name => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'));
  await Promise.all([exportDownloadMetadata(input('7654321', 1)), exportDownloadMetadata(input('7654322', 2))]);
  assert.equal(seriesRequests, 1);
  const series = await read('series.metadata.json');
  assert.equal(series.public.rating, 8.8);
  assert.equal(series.public.favorite_count, 47);
  assert.equal(series.public.reviews.items[0].avatar, 'https://example.com/a');
  const episode = await read('E1.metadata.json');
  assert.equal(episode.public.like_count, 12);
  assert.equal(episode.comments.limited, true);
  assert.equal(episode.comments.items[0].content, '评论');
  assert.equal(episode.comments.items[0].likes, 3);
  assert.equal(episode.danmaku.status, 'error');
  assert.equal((await read('E2.metadata.json')).danmaku.items[0].time, 4.5);
  failDanmaku = false;
  await exportDownloadMetadata(input('7654321', 1));
  assert.equal((await read('E1.metadata.json')).danmaku.items[0].text, '弹幕');
  assert.equal(seriesRequests, 1);
  assert.equal(commentsRequests, 2);
});

test('upgrades old metadata and preserves old danmaku while retrying a truncated or failed capture', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-upgrade-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567', episodeId = '7654321';
  const seriesFile = path.join(folder, 'series.metadata.json'), episodeFile = path.join(folder, 'E1.metadata.json');
  const available = { status: 'available' };
  await fs.writeFile(seriesFile, JSON.stringify({ kind: 'series', series_id: seriesId, source: 'hongguo', public: available }));
  await fs.writeFile(episodeFile, JSON.stringify({ kind: 'episode', series_id: seriesId, episode_id: episodeId,
    quality: '720p', public: available, comments: available,
    danmaku: { ...available, truncated: true, items: [{ time: 1, text: '已抓到' }, { time: 2, text: '只在旧数据中' }] },
  }));
  let attempts = 0, mediaProbes = 0, officialReads = 0;
  const inputs = {
    savePath: path.join(folder, 'E1.mp4'), episode: { series_id: seriesId, vid: episodeId, vid_index: 1 },
    quality: '720p', fileFingerprint: 'test-fingerprint', sourceProvider: 'web', check() {},
    async probeMedia() { mediaProbes++; return { duration_seconds: 81, width: 720, height: 1280, video_codec: 'h264' }; },
    fetchers: {
      async publicDetails() {
        officialReads++;
        return { success: true, rank_label: '热播榜 No.4', record_number: '测试备案号',
          cast: [{ name: '演员甲', avatar: 'https://example.com/a?token=hidden' }] };
      },
      async danmaku({ durationSeconds }) {
        assert.equal(durationSeconds, 81);
        attempts++;
        if (attempts === 1) return { success: false, stop_reason: 'request_error' };
        return { success: true, truncated: false, pages: 3, received: 2, stop_reason: 'source_end', items: [
          { id: '101', time: 1, text: '已抓到', likes: 10 }, { id: '102', time: 1, text: '已抓到', likes: 2 },
        ] };
      },
    },
  };
  const read = name => fs.readFile(name, 'utf8').then(JSON.parse);
  await exportDownloadMetadata(inputs);
  const first = await read(episodeFile);
  assert.equal(first.schema_version, 2);
  assert.equal(first.danmaku.status, 'partial');
  assert.equal(first.danmaku.total, 2);
  assert.equal(first.danmaku.stop_reason, 'request_error');
  assert.equal(first.media.duration_seconds, 81);
  assert.equal(first.source_provider, 'web');
  const series = await read(seriesFile);
  assert.equal(series.public.rank_label, '热播榜 No.4');
  assert.equal(series.public.cast[0].avatar, 'https://example.com/a');

  await exportDownloadMetadata(inputs);
  await exportDownloadMetadata(inputs);
  const second = await read(episodeFile);
  assert.equal(second.danmaku.status, 'available');
  assert.equal(second.danmaku.captured_count, 3);
  assert.equal(second.danmaku.received_count, 2);
  assert.equal(second.danmaku.source_total, null);
  assert.deepEqual(second.danmaku.items.map(item => item.id || item.text), ['101', '102', '只在旧数据中']);
  assert.equal(attempts, 2);
  assert.equal(mediaProbes, 1);
  assert.equal(officialReads, 1);
});

test('backfills existing third-party series catalog fields once', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-catalog-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let requests = 0;
  const inputs = {
    savePath: path.join(folder, 'E1.mp4'), episode: { series_id: 'hema:123', vid: 'hema:456', vid_index: 1 }, check() {},
    async fetchSeries(seriesId) {
      assert.equal(seriesId, 'hema:123');
      requests++;
      return { series_title: '目录样本', episode_count: 60, tags: ['都市'], completion_status: 'completed' };
    },
  };
  await exportDownloadMetadata(inputs);
  await exportDownloadMetadata(inputs);
  const series = JSON.parse(await fs.readFile(path.join(folder, 'series.metadata.json'), 'utf8'));
  assert.deepEqual(series.tags, ['都市']);
  assert.equal(series.total_episodes, 60);
  assert.equal(series.completion_status, 'completed');
  assert.equal(series.catalog_status, 'available');
  assert.equal(requests, 1);
});

test('records the public request failure and backfills comments independently from danmaku', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-public-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let failing = true, danmakuRequests = 0;
  const options = {
    savePath: path.join(folder, 'E1.mp4'), episode: { series_id: '1234567', vid: '7654321', vid_index: 1 }, check() {},
    fetchers: {
      async publicDetails(_seriesId, vid) {
        if (!vid) return { success: true, title: '样本' };
        if (failing) return { success: false, code: 'PUBLIC_DETAILS_HTTP', http_status: 503, stage: 'episode_directory',
          retryable: true, error: '官网请求失败（HTTP 503）' };
        return { success: true, episode_like_count: 15, episode_reviews: null };
      },
      async danmaku() { danmakuRequests++; return { success: true, items: [{ time: 1, text: '弹幕' }] }; },
    },
  };
  const read = () => fs.readFile(path.join(folder, 'E1.metadata.json'), 'utf8').then(JSON.parse);
  await exportDownloadMetadata(options);
  let episode = await read();
  assert.deepEqual(episode.public, { status: 'error', code: 'PUBLIC_DETAILS_HTTP', reason: '官网请求失败（HTTP 503）',
    http_status: 503, stage: 'episode_directory', retryable: true });
  assert.deepEqual(episode.comments, episode.public);
  failing = false;
  await exportDownloadMetadata(options);
  episode = await read();
  assert.equal(episode.public.like_count, 15);
  assert.equal(episode.comments.status, 'unavailable');
  assert.equal(danmakuRequests, 1);
});

test('upgrades a saved web preview to the first five pages of signed episode comments', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-comments-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567', vid = '7654321';
  const file = path.join(folder, 'E1.metadata.json');
  const available = { status: 'available' };
  await fs.writeFile(file, JSON.stringify({ kind: 'episode', schema_version: 2, series_id: seriesId, episode_id: vid,
    public: available, danmaku: available, comments: { ...available, limited: true, items: [{ content: '原官网预览' }] },
  }));

  const cursors = [];
  const row = (id, groupId = vid) => ({ comment: { comment_id: id, common: {
    group_id: groupId, status: 1, content: { text: '单集评论' }, create_timestamp: 1700000000,
    user_info: { base_info: { user_name: '作者', user_avatar: 'https://example.com/avatar?token=hidden' } },
  }, stat: { digg_count: 12, reply_count: 3 } } });
  const input = {
    savePath: path.join(folder, 'E1.mp4'), episode: { series_id: seriesId, vid }, check() {},
    fetchers: {
      async publicDetails() { return { success: true, title: '样本' }; },
      comments(options) {
        assert.equal(options.seriesId, seriesId);
        assert.equal(options.vid, vid);
        return fetchEpisodeComments({ ...options, transport: async (_url, body) => {
          cursors.push(JSON.parse(body).cursor);
          const page = cursors.length;
          if (page > 5) assert.fail('requested more than five comment pages');
          return { data: { code: 0, data: { data_list: [row('7200000000000000001'), row('2', '7654322')],
            common_list_info: { has_more: true, cursor: `cursor-${page}`, total: 400 },
          } } };
        } });
      },
    },
  };
  await exportDownloadMetadata(input);
  await exportDownloadMetadata(input);
  assert.deepEqual(cursors, ['', 'cursor-1', 'cursor-2', 'cursor-3', 'cursor-4']);
  const episode = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(episode.comments, {
    status: 'available', source: 'official', total: 400, limited: true, pages: 5, received_count: 10,
    captured_count: 1, stop_reason: 'page_limit', items: [{ id: '7200000000000000001', author: '作者',
      avatar: 'https://example.com/avatar', content: '单集评论', created_at: 1700000000000,
      likes: 12, replies: 3, rating: null }],
  });
});

test('explicit refresh rereads successful fields once per directory and keeps data if fetching fails', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-refresh-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567';
  let seriesCalls = 0, episodesFail = false, captures = 0;
  const options = (vid, file) => ({ savePath: path.join(folder, file), episode: { vid, series_id: seriesId }, check() {},
    fetchers: {
      async publicDetails(_sid, episodeId) {
        if (!episodeId) return { success: true, rating: ++seriesCalls };
        return episodesFail ? { success: false } : { success: true, episode_like_count: 9 };
      },
      async danmaku() { return { success: true, items: [{ id: String(++captures), time: 1, text: '条目' }] }; },
    },
  });
  const first = options('7654321', 'E1.mp4'), second = options('7654322', 'E2.mp4');
  await exportDownloadMetadata(first);
  await exportDownloadMetadata(second);
  episodesFail = true;
  const seriesJobs = new Map();
  const a = await exportDownloadMetadata({ ...first, refresh: true, seriesJobs });
  await exportDownloadMetadata({ ...second, refresh: true, seriesJobs });
  assert.equal(a.episode.public, 'error');
  assert.equal(seriesCalls, 2);
  const series = JSON.parse(await fs.readFile(path.join(folder, 'series.metadata.json'), 'utf8'));
  const episode = JSON.parse(await fs.readFile(path.join(folder, 'E1.metadata.json'), 'utf8'));
  assert.equal(series.public.rating, 2);
  assert.equal(episode.public.like_count, 9);
  assert.equal(episode.danmaku.total, 2);
});
