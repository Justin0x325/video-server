const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fetchDanmaku, fetchEpisodeComments, requestWindow } = require('./danmaku');

const vid = '1234567';
const seriesId = '1234568';
const comment = id => ({ comment: {
  comment_id: id, common: { group_id: vid, status: 1, content: { text: '同一条内容' }, create_timestamp: '1700000000' },
  expand: { offset_time: 1000 }, stat: { digg_count: 12, reply_count: 3 },
} });

test('follows a moving cursor through two empty pages and deduplicates by upstream ID', async () => {
  const starts = [];
  const result = await fetchDanmaku({ seriesId, vid, fresh: true, transport: async (_url, body) => {
    const start = JSON.parse(body).business_param.start_offset_time;
    starts.push(start);
    const done = start === 90000;
    const rows = start === 0 ? [comment('7200000000000000001')]
      : done ? [comment('7200000000000000001'), comment('7200000000000000002')] : [];
    return { data: { code: 0, data: { data_list: rows,
      common_list_info: { has_more: !done, cursor: { end_offset_time: start + 30000 } },
    } } };
  } });
  assert.deepEqual(starts, [0, 30000, 60000, 90000]);
  assert.equal(result.truncated, false);
  assert.equal(result.stop_reason, 'source_end');
  assert.equal(result.pages, 4);
  assert.equal(result.received, 3);
  assert.deepEqual(result.items.map(({ id, created_at, likes, replies }) => ({ id, created_at, likes, replies })), [
    { id: '7200000000000000001', created_at: 1700000000000, likes: 12, replies: 3 },
    { id: '7200000000000000002', created_at: 1700000000000, likes: 12, replies: 3 },
  ]);
});

test('stops a stalled cursor and retains already collected rows', async () => {
  const result = await fetchDanmaku({ seriesId, vid, fresh: true, transport: async (_url, body) => {
    const start = JSON.parse(body).business_param.start_offset_time;
    return { data: { code: 0, data: { data_list: start ? [] : [comment('9')],
      common_list_info: { has_more: true, cursor: { end_offset_time: 30000 } },
    } } };
  } });
  assert.equal(result.truncated, true);
  assert.equal(result.stop_reason, 'cursor_stalled');
  assert.equal(result.pages, 2);
  assert.equal(result.total, 1);
});

test('uses the verified video duration to stop advancing past the playable timeline', async () => {
  const starts = [];
  const result = await fetchDanmaku({ seriesId, vid, durationSeconds: 100, fresh: true, transport: async (_url, body) => {
    const start = JSON.parse(body).business_param.start_offset_time;
    starts.push(start);
    return { data: { code: 0, data: { data_list: start === 90000 ? [comment('1')] : [],
      common_list_info: { has_more: true, cursor: { end_offset_time: start + 30000 } },
    } } };
  } });
  assert.deepEqual(starts, [0, 30000, 60000, 90000]);
  assert.equal(result.stop_reason, 'timeline_end');
  assert.equal(result.truncated, false);
  assert.equal(result.total, 1);
});

test('requests episode comments with the signed headers and forwards the returned cursor', async () => {
  const signing = { now: () => 1700000000000, random: size => Buffer.alloc(size, 1) };
  let danmakuHeaders;
  await requestWindow({ ...signing, vid, bookId: seriesId, start: 0, duration: 1000,
    transport: async (_url, _body, { headers }) => {
      danmakuHeaders = headers;
      return { data: { code: 0, data: { data_list: [] } } };
    },
  });

  const requests = [];
  const result = await fetchEpisodeComments({ ...signing, seriesId, vid, transport: async (url, body, { headers }) => {
    assert.equal(new URL(url).pathname, `/novel/commentapi/comment/list/${vid}/v1/`);
    assert.equal(headers['Comment-Source'], '4');
    assert.equal(headers['Server-Channel'], '18');
    for (const name of Object.keys(danmakuHeaders).filter(name => !['Comment-Source', 'Server-Channel'].includes(name))) {
      assert.ok(headers[name] === danmakuHeaders[name], `${name} should match the danmaku request`);
    }
    requests.push(JSON.parse(body));
    if (requests.length > 2) assert.fail('requested another page after has_more=false');
    return { data: { code: 0, data: { data_list: [comment(String(requests.length))],
      common_list_info: { has_more: requests.length === 1, cursor: `cursor-${requests.length}`, total_count: 2 },
    } } };
  } });

  const expected = {
    comment_source: 4, server_channel: 18, group_id: vid, group_type: 30, comment_type: 4,
    sort: 1, count: 20, cursor: '', aid: 8662, compliance_status: 0,
    business_param: { book_id: seriesId, req_type: 0 }, need_count: true,
  };
  assert.deepEqual(requests, [expected, { ...expected, cursor: 'cursor-1' }]);
  assert.equal(result.success, true);
  assert.equal(result.stop_reason, 'source_end');
  assert.deepEqual(result.pages.map(page => page.data_list[0].comment.comment_id), ['1', '2']);
  assert.equal(result.pages[0].common_list_info.total_count, 2);
});

test('stops episode comment pagination when the cursor stops changing', async () => {
  const cursors = [];
  const result = await fetchEpisodeComments({ seriesId, vid, transport: async (_url, body) => {
    cursors.push(JSON.parse(body).cursor);
    if (cursors.length > 2) assert.fail('requested another page with an unchanged cursor');
    return { data: { code: 0, data: { data_list: [], common_list_info: { has_more: true, cursor: 'same' } } } };
  } });
  assert.deepEqual(cursors, ['', 'same']);
  assert.equal(result.stop_reason, 'cursor_stalled');
  assert.equal(result.pages.length, 2);
});

test('full captures resume saved positions and keep more items than the legacy presentation cap', async () => {
  const page = { data_list: [comment('1')], common_list_info: { has_more: true, cursor: 'saved' } };
  const updates = [];
  const comments = await fetchEpisodeComments({ seriesId, vid, resume: { cursor: 'saved', pages: [page] },
    checkpoint: value => updates.push(value), transport: async (_url, body) => {
      assert.equal(JSON.parse(body).cursor, 'saved');
      return { data: { code: 0, data: { data_list: [], common_list_info: { has_more: false } } } };
    },
  });
  assert.equal(comments.stop_reason, 'source_end');
  assert.equal(updates[0].pages.length, 2);

  const items = Array.from({ length: 3000 }, (_, index) => ({ id: String(index + 2), time: 1, text: 'fixture' }));
  const danmaku = await fetchDanmaku({ seriesId, vid, resume: { items, nextMs: 12000, pages: 1, received: 3000 },
    checkpoint: value => updates.push(value), transport: async (_url, body) => {
      assert.equal(JSON.parse(body).business_param.start_offset_time, 12000);
      return { data: { code: 0, data: { data_list: [comment('1')], common_list_info: { has_more: false } } } };
    },
  });
  assert.equal(danmaku.stop_reason, 'source_end');
  assert.equal(danmaku.truncated, false);
  assert.equal(danmaku.items.length, 3001);
});

test('full capture without a local video requires an explicit last page', async () => {
  const run = hasMore => fetchDanmaku({ seriesId, vid, checkpoint() {}, transport: async () => ({
    data: { code: 0, data: { data_list: [comment('1')],
      common_list_info: hasMore === undefined ? {} : { has_more: hasMore } } },
  }) });
  assert.equal((await run(undefined)).stop_reason, 'no_cursor');
  assert.equal((await run(false)).stop_reason, 'source_end');
});
