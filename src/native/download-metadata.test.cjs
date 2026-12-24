const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { exportDownloadMetadata, episodePartPath, readSidecar, writeSidecar } = require('./download-metadata');
const { fetchEpisodeComments } = require('./danmaku');

const videoDetail = (seriesId, ...episodes) => ({ series_id: seriesId, episodes });
const episodeCounts = (vid, index, likes, comments) => ({
  vid, vid_index: index, like_count: likes, comment_count: comments,
});

async function readEpisode(file) {
  const json = async name => JSON.parse(await fs.readFile(name, 'utf8'));
  const result = await json(file);
  for (const part of ['comments', 'danmaku']) {
    try { result[part] = (await json(episodePartPath(file, part)))[part]; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return result;
}

test('base sidecars publish before episode discussions and only discussions are fetched during backfill', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-stages-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567', vid = '7654321';
  const calls = [];
  const options = { savePath: path.join(folder, 'E1.mp4'), episode: { series_id: seriesId, vid, vid_index: 1 },
    check() {}, fileFingerprint: 'verified-video', async probeMedia() {
      calls.push('probe');
      return { duration_seconds: 45 };
    }, fetchers: {
      async publicDetails(_seriesId, episodeId) {
        calls.push(episodeId ? 'episode preview' : 'series');
        return { success: true, title: '剧目', reviews: { total: 1, items: [{ content: '整剧剧评' }] } };
      },
      async videoDetail() {
        calls.push('counts');
        return videoDetail(seriesId, episodeCounts(vid, 1, 7, 9));
      },
      async comments() {
        calls.push('comments');
        return { success: true, pages: [], stop_reason: 'source_end' };
      },
      async danmaku({ durationSeconds }) {
        calls.push('danmaku');
        assert.equal(durationSeconds, 45);
        return { success: true, items: [{ time: 4.5, text: '弹幕' }] };
      },
    },
  };
  const read = name => fs.readFile(path.join(folder, name), 'utf8');
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'details' })).needsBase, true);
  assert.deepEqual(calls, []);
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'base' })).complete, true);
  assert.deepEqual(calls.sort(), ['counts', 'series']);
  const series = await read('series.metadata.json');
  assert.equal(JSON.parse(series).public.reviews.items[0].content, '整剧剧评');
  const base = JSON.parse(await read('E1.metadata.json'));
  assert.equal(base.public.comment_count, 9);
  assert.equal(base.comments, undefined);
  assert.equal(base.danmaku, undefined);
  await assert.rejects(read('E1.comments.json'), { code: 'ENOENT' });
  await assert.rejects(read('E1.danmaku.json'), { code: 'ENOENT' });
  calls.length = 0;
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'details' })).complete, true);
  assert.deepEqual(calls.sort(), ['comments', 'danmaku', 'probe']);
  assert.equal(await read('series.metadata.json'), series);
  const enriched = await readEpisode(path.join(folder, 'E1.metadata.json'));
  assert.deepEqual(JSON.parse(await read('E1.metadata.json')), base);
  assert.deepEqual(enriched.public, base.public);
  assert.equal(base.locked, false);
  for (const key of ['media', 'quality', 'source_provider', 'video']) assert.ok(!Object.hasOwn(base, key));
  assert.equal(enriched.comments.status, 'available');
  assert.equal(enriched.danmaku.items[0].text, '弹幕');

  const seriesFile = path.join(folder, 'series.metadata.json');
  await fs.unlink(seriesFile);
  calls.length = 0;
  const resumed = await exportDownloadMetadata({ ...options, stage: 'details' });
  assert.equal(resumed.needsBase, true);
  assert.equal(resumed.complete, false);
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'base' })).complete, true);
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'details' })).complete, true);
  assert.deepEqual(calls, ['series']);
});

test('ID filenames keep existing episode metadata and refill the missing sidecar', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-id-metadata-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const seriesId = '1234567', vid = '7654321';
  const folder = path.join(root, seriesId);
  await fs.mkdir(folder);
  const seriesFile = path.join(folder, `${seriesId}_metadata.json`);
  const episodeFile = path.join(folder, `1_${vid}_metadata.json`);
  let seriesReads = 0, episodeReads = 0;
  const options = { savePath: path.join(folder, `1_${vid}.mp4`),
    episode: { series_id: seriesId, vid, vid_index: 1 }, check() {}, fetchers: {
      async publicDetails() { seriesReads++; return { success: true, title: '测试剧目' }; },
      async videoDetail() { episodeReads++; return videoDetail(seriesId, episodeCounts(vid, 1, 7, 9)); },
      async comments() { return { success: true, pages: [], stop_reason: 'source_end' }; },
      async danmaku() { return { success: true, items: [] }; },
    } };
  assert.equal((await exportDownloadMetadata(options)).complete, true);
  await fs.unlink(seriesFile);
  await exportDownloadMetadata(options);
  assert.equal(episodeReads, 1);
  assert.equal(seriesReads, 2);
  await fs.unlink(episodeFile);
  await exportDownloadMetadata(options);
  assert.equal(episodeReads, 2);
  assert.equal(seriesReads, 2);
  assert.deepEqual((await fs.readdir(folder)).sort(), [episodeFile, seriesFile, episodePartPath(episodeFile, 'comments'), episodePartPath(episodeFile, 'danmaku')].map(file => path.basename(file)).sort());
  assert.equal(JSON.parse(await fs.readFile(episodeFile, 'utf8')).episode_id, vid);
  await fs.writeFile(episodeFile, '{broken');
  assert.equal((await exportDownloadMetadata(options)).complete, true);
  assert.equal(JSON.parse(await fs.readFile(episodeFile, 'utf8')).episode_id, vid);
  await fs.writeFile(seriesFile, '{broken');
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'details' })).needsBase, true);
  assert.equal((await exportDownloadMetadata({ ...options, stage: 'base' })).complete, true);
  const foreign = JSON.stringify({ kind: 'series', series_id: '7654322', source: 'hongguo', public: { status: 'available' } });
  await fs.writeFile(seriesFile, foreign);
  await assert.rejects(exportDownloadMetadata({ ...options, stage: 'details' }), /剧目元数据目录冲突/);
  assert.equal(await fs.readFile(seriesFile, 'utf8'), foreign);
});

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
        return { success: true, episode_like_count: 99,
          episode_reviews: { total: 81, items: [{ author: '公开用户', content: '评论', likes: 3 }] } };
      }
      seriesRequests++;
      return { success: true, title: '样本', rating: 8.8, rating_count: 20, favorite_count: 47,
        cover: 'https://p9-reading-sign.fqnovelpic.com/novel-pic/poster~variant.jpeg?signature=sample',
        like_count: 90, reviews: { total: 30, items: [{ content: '剧评', avatar: 'https://example.com/a?token=hidden' }] } };
    },
    async videoDetail(seriesId) {
      return videoDetail(seriesId, episodeCounts('7654321', 1, 12, 82), episodeCounts('7654322', 2, 0, 0));
    },
    async danmaku({ vid }) {
      if (failDanmaku && vid === '7654321') return { success: false };
      return { success: true, total: 1, items: [{ text: '弹幕', time: 4.5 }] };
    },
  };
  const input = (vid, n) => ({ savePath: path.join(folder, 'E' + n + '.mp4'),
    episode: { series_id: '1234567', vid, vid_index: n }, quality: '720p', check() {}, fetchers,
    series: { episodes: [
      { vid: '7654321', vid_index: 1, cover: '//p3-novel.byteimg.com/novel-pic/frame~variant.heic' },
      { vid: '7654322', vid_index: 2, cover: 'https://example.com/frame.jpg?size=640' },
    ] } });
  const read = async name => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'));
  await Promise.all([exportDownloadMetadata(input('7654321', 1)), exportDownloadMetadata(input('7654322', 2))]);
  assert.equal(seriesRequests, 1);
  const series = await read('series.metadata.json');
  assert.equal(series.cover_url, 'https://p3-novel.byteimg.com/novel-pic/poster~tplv-shrink:640:0.image');
  assert.equal(series.public.cover_url, series.cover_url);
  assert.deepEqual(series.episodes.map(episode => episode.cover_url), [
    'https://p3-novel.byteimg.com/novel-pic/frame~tplv-shrink:640:0.image', 'https://example.com/frame.jpg',
  ]);
  assert.equal(series.public.rating, 8.8);
  assert.equal(series.public.favorite_count, 47);
  assert.equal(series.public.reviews.items[0].avatar, 'https://example.com/a');
  const episode = await readEpisode(path.join(folder, 'E1.metadata.json'));
  assert.deepEqual(episode.public, { status: 'available', source: 'openhongguo', like_count: 12, comment_count: 82 });
  assert.equal(episode.comments.limited, true);
  assert.equal(episode.comments.items[0].content, '评论');
  assert.equal(episode.comments.items[0].likes, 3);
  assert.equal(episode.danmaku.status, 'error');
  const second = await readEpisode(path.join(folder, 'E2.metadata.json'));
  assert.equal(second.danmaku.items[0].time, 4.5);
  assert.deepEqual(second.public, { status: 'available', source: 'openhongguo', like_count: 0, comment_count: 0 });
  failDanmaku = false;
  await exportDownloadMetadata(input('7654321', 1));
  assert.equal((await readEpisode(path.join(folder, 'E1.metadata.json'))).danmaku.items[0].text, '弹幕');
  assert.equal(seriesRequests, 1);
  assert.equal(commentsRequests, 2);
});

test('preserves saved danmaku while retrying a truncated or failed capture', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-upgrade-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567', episodeId = '7654321';
  const seriesFile = path.join(folder, 'series.metadata.json'), episodeFile = path.join(folder, 'E1.metadata.json');
  const available = { status: 'available' };
  await fs.writeFile(seriesFile, JSON.stringify({ kind: 'series', series_id: seriesId, source: 'hongguo', public: available }));
  await fs.writeFile(episodeFile, JSON.stringify({ kind: 'episode', series_id: seriesId, episode_id: episodeId,
    quality: '720p', public: { ...available, source: 'video_detail' },
  }));
  await fs.writeFile(episodeFile.replace(/\.metadata\.json$/, '.danmaku.json'), JSON.stringify({
    kind: 'danmaku', series_id: seriesId, episode_id: episodeId, index: 1,
    danmaku: { ...available, truncated: true, items: [{ time: 1, text: '已抓到' }, { time: 2, text: '只在旧数据中' }] },
  }));
  await fs.writeFile(episodeFile.replace('.metadata.json', '.comments.json'), JSON.stringify({
    kind: 'comments', series_id: seriesId, episode_id: episodeId, index: 1, comments: available,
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
  const first = await readEpisode(episodeFile);
  assert.equal(first.schema_version, 2);
  assert.equal(first.danmaku.status, 'partial');
  assert.equal(first.danmaku.total, 2);
  assert.equal(first.danmaku.items[1].text, '只在旧数据中');
  assert.equal(first.danmaku.stop_reason, 'request_error');
  assert.equal(first.media, undefined);
  assert.equal(first.source_provider, undefined);
  const series = await read(seriesFile);
  assert.equal(series.public.rank_label, '热播榜 No.4');
  assert.equal(series.public.cast[0].avatar, 'https://example.com/a');

  await exportDownloadMetadata(inputs);
  await exportDownloadMetadata(inputs);
  const second = await readEpisode(episodeFile);
  assert.equal(second.danmaku.status, 'available');
  assert.equal(second.danmaku.captured_count, 3);
  assert.equal(second.danmaku.received_count, 2);
  assert.equal(second.danmaku.source_total, null);
  assert.deepEqual(second.danmaku.items.map(item => item.id || item.text), ['101', '102', '只在旧数据中']);
  assert.equal(attempts, 2);
  assert.equal(mediaProbes, 2);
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

test('retries episode counts from video detail independently of web comments and danmaku', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-public-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let phase = 'failed', danmakuRequests = 0;
  const options = {
    savePath: path.join(folder, 'E1.mp4'), episode: { series_id: '1234567', vid: '7654321', vid_index: 1 }, check() {},
    fetchers: {
      async publicDetails(_seriesId, vid) {
        if (!vid) return { success: true, title: '样本' };
        return { success: false, source_limited: true };
      },
      async videoDetail(seriesId) {
        if (phase === 'failed') throw Object.assign(new Error('请求失败'), { status: 503 });
        const index = phase === 'mismatch' ? 2 : 1;
        return videoDetail(seriesId, episodeCounts('7654321', index, 15, null));
      },
      async danmaku() { danmakuRequests++; return { success: true, items: [{ time: 1, text: '弹幕' }] }; },
    },
  };
  const read = () => readEpisode(path.join(folder, 'E1.metadata.json'));
  await exportDownloadMetadata(options);
  let episode = await read();
  assert.deepEqual(episode.public, { status: 'error', source: 'openhongguo', code: 'VIDEO_DETAIL_REQUEST_FAILED',
    reason: '红果分集详情请求失败', http_status: 503 });
  assert.equal(episode.comments, undefined);
  assert.equal(danmakuRequests, 0);
  phase = 'mismatch';
  await exportDownloadMetadata(options);
  episode = await read();
  assert.equal(episode.public.code, 'VIDEO_DETAIL_EPISODE_MISMATCH');
  phase = 'ready';
  await exportDownloadMetadata(options);
  episode = await read();
  assert.deepEqual(episode.public, { status: 'available', source: 'openhongguo', like_count: 15, comment_count: null });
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
    public: { status: 'unavailable', code: 'EPISODE_COMMENTS_UNAVAILABLE' },
  }));

  await fs.writeFile(file.replace('.metadata.json', '.comments.json'), JSON.stringify({
    kind: 'comments', series_id: seriesId, episode_id: vid,
    comments: { ...available, limited: true, items: [{ content: '原官网预览' }] },
  }));
  await fs.writeFile(file.replace('.metadata.json', '.danmaku.json'), JSON.stringify({
    kind: 'danmaku', schema_version: 2, series_id: seriesId, episode_id: vid, danmaku: available,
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
      async videoDetail(seriesId) { return videoDetail(seriesId, episodeCounts(vid, 1, 21, 400)); },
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
  const episode = await readEpisode(file);
  assert.deepEqual(episode.public, { status: 'available', source: 'openhongguo', like_count: 21, comment_count: 400 });
  assert.deepEqual(episode.comments, {
    status: 'available', source: 'official', total: 400, limited: true, pages: 5, received_count: 10,
    captured_count: 1, stop_reason: 'page_limit', items: [{ id: '7200000000000000001', author: '作者',
      avatar: 'https://example.com/avatar', content: '单集评论', created_at: 1700000000000,
      likes: 12, replies: 3, rating: null }],
  });
});

test('preserves prior official comments when another attempt only fetches part of the list', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-comments-retry-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567', vid = '7654321';
  const file = path.join(folder, 'E1.metadata.json');
  const row = (id, text) => ({ comment: { comment_id: id, common: {
    group_id: vid, status: 1, content: { text },
  } } });
  let rows = [row('1', 'old'), row('2', 'retained'), row('3', 'also retained')];
  const input = { savePath: path.join(folder, 'E1.mp4'), episode: { series_id: seriesId, vid, vid_index: 1 }, check() {},
    fetchers: {
      async publicDetails() { return { success: true, title: '样本' }; },
      async videoDetail() { return videoDetail(seriesId, episodeCounts(vid, 1, 0, 10)); },
      async danmaku() { return { success: true, items: [] }; },
      async comments() {
        return { pages: [{ data_list: rows, common_list_info: { total: 10 } }], stop_reason: 'request_error' };
      },
    },
  };
  assert.equal((await exportDownloadMetadata(input)).complete, false);
  rows = [row('1', 'updated'), row('4', 'new')];
  assert.equal((await exportDownloadMetadata(input)).complete, false);
  const { comments } = await readEpisode(file);
  assert.equal(comments.status, 'partial');
  assert.equal(comments.captured_count, 4);
  assert.deepEqual(comments.items.map(({ id, content }) => [id, content]), [
    ['1', 'updated'], ['2', 'retained'], ['3', 'also retained'], ['4', 'new'],
  ]);
});

test('explicit refresh rereads successful fields once per directory and keeps data if fetching fails', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-refresh-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const seriesId = '1234567';
  let seriesCalls = 0, episodesFail = false, captures = 0;
  const collected = [];
  const directory = { series_id: seriesId, episodes: [{ vid: '7654321', vid_index: 1 }, { vid: '7654322', vid_index: 2 }] };
  const options = (vid, file) => ({ series: directory, savePath: path.join(folder, file), episode: { vid, series_id: seriesId }, check() {},
    onCollected(episodeId, kind, _file, collectedAt) { collected.push({ episodeId, kind, collectedAt }); },
    fetchers: {
      async publicDetails(_sid, episodeId) {
        if (!episodeId) return { success: true, rating: ++seriesCalls };
        return { success: false };
      },
      async videoDetail(sid) {
        if (episodesFail) throw new Error('刷新失败');
        return videoDetail(sid, episodeCounts('7654321', 1, 9, 3), episodeCounts('7654322', 2, 8, 4));
      },
      async danmaku() { return { success: true, stop_reason: 'source_end', items: [{ id: String(++captures), time: 1, text: '条目' }] }; },
    },
  });
  const first = options('7654321', 'E1.mp4'), second = options('7654322', 'E2.mp4');
  await exportDownloadMetadata(first);
  await exportDownloadMetadata(second);
  const initial = collected.filter(entry => entry.kind === 'metadata');
  assert.deepEqual(initial.map(entry => entry.episodeId).sort(), ['', '7654321', '7654322']);
  assert.ok(initial.every(entry => /^\d{4}-\d{2}-\d{2}T.*Z$/.test(entry.collectedAt)));
  collected.length = 0;
  episodesFail = true;
  const seriesJobs = new Map();
  const a = await exportDownloadMetadata({ ...first, refresh: true, seriesJobs });
  await exportDownloadMetadata({ ...second, refresh: true, seriesJobs });
  assert.equal(a.episode.public, 'error');
  assert.equal(seriesCalls, 2);
  assert.deepEqual(collected.filter(entry => entry.kind === 'metadata').map(entry => entry.episodeId), ['']);
  const series = JSON.parse(await fs.readFile(path.join(folder, 'series.metadata.json'), 'utf8'));
  const episode = await readEpisode(path.join(folder, 'E1.metadata.json'));
  assert.equal(series.public.rating, 2);
  assert.equal(episode.public.like_count, 9);
  assert.equal(episode.danmaku.total, 1);
});

test('concurrent sidecar writers cannot overwrite a newer complete document', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-metadata-race-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const p = path.join(folder, 'metadata.json');
  await fs.writeFile(p, '{"revision":0}');
  const snapshot = await readSidecar(p);
  const [newer, stale] = await Promise.allSettled([
    writeSidecar(p, snapshot, { revision: 1, contents: ['complete'] }, () => {}),
    writeSidecar(p, snapshot, { revision: 2 }, () => {}),
  ]);
  assert.equal(newer.status, 'fulfilled');
  assert.match(stale.reason.message, /文件已变化/);
  assert.deepEqual(JSON.parse(await fs.readFile(p)), { revision: 1, contents: ['complete'] });
  assert.deepEqual(await fs.readdir(folder), ['metadata.json']);
});
