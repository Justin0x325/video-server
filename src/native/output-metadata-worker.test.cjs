// SPDX-License-Identifier: GPL-3.0-only
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { openDownloadState, metadataParts } = require('./download-state');
const { currentArtifact } = require('./artifact-files');
const provider = require('./hongguo');
const discussion = require('./danmaku');

const sid = '7609630308928867352', vid = '7609630308928867353';
const secondVid = '7609630308928867354';
const input = { source: 'hongguo', episodeId: vid, episode: { vid_index: 1, title: 'Fixture' } };
const commentsDone = { success: true, pages: [], stop_reason: 'source_end' };
const danmakuDone = { success: true, items: [], stop_reason: 'source_end' };
const failure = () => { throw Object.assign(new Error('fixture rejected'), { retryable: false }); };

async function until(condition) {
  const deadline = Date.now() + 4000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for metadata');
    await sleep(10);
  }
}

async function setup(t, handlers, series = sid, source = 'hongguo') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-split-metadata-'));
  let state;
  let active;
  let lookups = 0;
  t.mock.method(provider, 'fetchSdkEpisodeDetails', async (_series, options) => {
    lookups++;
    if (handlers.base) await handlers.base(options);
    return { series_id: sid, episodes: [{ vid, vid_index: 1, like_count: 4 },
      { vid: secondVid, vid_index: 2, like_count: 5 }] };
  });
  t.mock.method(discussion, 'fetchEpisodeComments', handlers.comments);
  t.mock.method(discussion, 'fetchDanmaku', handlers.danmaku);
  delete require.cache[require.resolve('./output-metadata-worker')];
  const { createOutputMetadataWorker } = require('./output-metadata-worker');
  const open = () => {
    state = openDownloadState(path.join(root, 'state.sqlite'));
    const controller = new AbortController();
    const worker = createOutputMetadataWorker({ state, root, signal: controller.signal, isEnabled: () => true, log: handlers.log || assert.fail });
    active = { controller, worker };
    return worker;
  };
  const stop = async () => {
    if (!active) return;
    active.controller.abort();
    await active.worker.stop();
    state.close();
    active = null;
  };
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
    delete require.cache[require.resolve('./output-metadata-worker')];
  });
  open();
  return {
    root, open, stop, db: () => state, lookups: () => lookups,
    plan: (batch, parts, items = [input], operation = 'download') => {
      state.createBatch({ id: batch, root, operation, createdAt: Date.now(), phase: 'settled',
        origin: { type: 'outputs', outputs: ['metadata'], ...(handlers.service && { kind: 'service' }) } }, []);
      state.planOutputs(batch, series, { metadataTotal: items.length }, items.map(item => ({ ...item, parts })));

      active.worker.wake();
    },
    key: (type, id = vid) => state.getArtifact(source, series, id, type),
    tasks: batch => state.batchTasks(batch),
    row: (batch, id = vid) => state.getMetadataWork(batch, series, id),
    checkpoint: (batch, part) => state.metadataCheckpoint({ batch, series, episode: vid }, part),
  };
}

test('SDK statistics survive planning and produce the API document without any media or extra requests', async t => {
  const runtime = await setup(t, { comments: failure, danmaku: failure });
  const episode = { ...input.episode, vid, series_id: sid, like_count: 0, comment_count: 12 };
  const { readEpisodeMetadata } = require('./service-metadata');
  t.mock.method(provider, 'fetchEpisodeList', async () => ({ series_id: sid, episodes: [episode] }));
  const request = { source: 'hongguo', seriesId: sid, episodeId: vid };
  const live = await readEpisodeMetadata(request);
  assert.deepEqual(live.public, { status: 'available', source: 'openhongguo', like_count: 0, comment_count: 12 });
  runtime.plan('sdk', ['base'], [{ ...input, episode, quality: '1080p', sourceProvider: 'app' }]);
  await until(() => runtime.row('sdk').status === 'completed');
  const read = async () => JSON.parse(await fs.readFile(path.join(runtime.root, runtime.key('metadata').relative_path), 'utf8'));
  const saved = await read();
  assert.deepEqual(saved, { ...live, fetched_at: saved.fetched_at });
  for (const key of ['media', 'video', 'quality', 'source_provider']) assert.ok(!Object.hasOwn(saved, key));
  runtime.plan('updated', ['base'], [{ ...input, refresh: true, episode: { ...episode, comment_count: 15 } }], 'update');
  await until(() => runtime.row('updated').status === 'completed');
  assert.equal((await read()).public.comment_count, 15);
  assert.equal(runtime.lookups(), 0);
  await assert.rejects(readEpisodeMetadata({ ...request, episode: { ...episode, series_id: '999999' } }),
    { code: 'VIDEO_DETAIL_EPISODE_MISMATCH' });
  t.mock.method(require('axios'), 'get', async () => ({ data: 'window._ROUTER_DATA=' + JSON.stringify({
    loaderData: { player: { vid, seriesDetail: { series_id: sid, episode_cnt: 1 } } },
  }) }));
  const missing = await readEpisodeMetadata({ ...request, episode: { ...episode, like_count: null, comment_count: null } });
  assert.equal(missing.public.status, 'unavailable');
});

for (const part of ['comments', 'danmaku']) {
  test(`base publishes before discussions, and ${part} can fail and retry independently`, async t => {
    let shouldFail = true, comments = 0, danmaku = 0;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    t.after(release);
    const runtime = await setup(t, {
      comments: async () => {
        comments++;
        if (part === 'comments' && shouldFail) { await held; failure(); }
        return commentsDone;
      },
      danmaku: async ({ durationSeconds }) => {
        assert.equal(durationSeconds, undefined, 'no media fixture');
        danmaku++;
        if (part === 'danmaku' && shouldFail) { await held; failure(); }
        return danmakuDone;
      },
    });
    runtime.plan('first');
    await until(() => currentArtifact(runtime.root, runtime.key('metadata')));
    const base = runtime.key('metadata');
    const text = await fs.readFile(path.join(runtime.root, base.relative_path), 'utf8');
    assert.equal(JSON.parse(text).public.like_count, 4);
    assert.equal(JSON.parse(text).comments, undefined);
    assert.equal(JSON.parse(text).danmaku, undefined);
    assert.equal(runtime.key(part), undefined);
    release();
    await until(() => runtime.row('first').status === 'failed');
    assert.equal(metadataParts(runtime.row('first'))[part].status, 'failed');
    const other = part === 'comments' ? 'danmaku' : 'comments';
    assert.ok(currentArtifact(runtime.root, runtime.key(other)));
    shouldFail = false;
    runtime.plan('retry', [part]);
    await until(() => runtime.row('retry').status === 'completed');
    assert.ok(currentArtifact(runtime.root, runtime.key(part)));
    assert.equal(await fs.readFile(path.join(runtime.root, base.relative_path), 'utf8'), text);
    assert.equal(runtime.lookups(), 1);
    assert.deepEqual([comments, danmaku], part === 'comments' ? [2, 1] : [1, 2]);
  });
}

test('reopen SQLite and resume a partially sampled episode without fetching its base again', async t => {
  let continued = false;
  const runtime = await setup(t, {
    comments: async ({ checkpoint, resume, signal }) => {
      if (resume) {
        assert.equal(resume.cursor, 'cursor-after-page-one');
        continued = true;
        return commentsDone;
      }
      checkpoint({ pages: [], cursor: 'cursor-after-page-one', stop_reason: 'page_limit' });
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return { success: false, pages: [], stop_reason: 'cancelled' };
    },
    danmaku: async () => danmakuDone,
  });
  runtime.plan('first');
  await until(() => runtime.checkpoint('first', 'comments') && currentArtifact(runtime.root, runtime.key('metadata')));
  assert.ok(currentArtifact(runtime.root, runtime.key('metadata')));
  await runtime.stop();
  runtime.open().wake();
  await until(() => runtime.row('first').status === 'completed');
  assert.equal(continued, true);
  assert.equal(runtime.lookups(), 1);
  assert.equal(runtime.checkpoint('first', 'comments'), null);
});

test('a blocked first episode comment leaves both episodes’ base and danmaku lanes free', async t => {
  let commentStarted = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const runtime = await setup(t, {
    comments: async ({ vid: current, signal }) => {
      if (current === vid) {
        commentStarted = true;
        await Promise.race([gate, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))]);
      }
      return commentsDone;
    },
    danmaku: async () => danmakuDone,
  });
  runtime.plan('two-episodes', undefined, [input, { ...input, episodeId: secondVid, episode: { vid_index: 2, title: 'Second' } }]);
  await until(() => commentStarted && ['metadata', 'danmaku'].every(part =>
    currentArtifact(runtime.root, runtime.key(part)) && currentArtifact(runtime.root, runtime.key(part, secondVid))));
  assert.equal(runtime.key('comments'), undefined);
  assert.equal(runtime.key('comments', secondVid), undefined);
  const before = runtime.tasks('two-episodes');
  assert.deepEqual(Object.keys(before).sort(), ['comments', 'danmaku', 'media', 'metadata']);
  assert.equal(before.comments.status, 'running');
  assert.equal(before.metadata.completed, 2);
  assert.equal(before.danmaku.completed, 2);
  for (const task of Object.values(before)) {
    assert.equal(task.batchId, 'two-episodes');
    assert.ok(!('episodeId' in task));
  }
  release();
  await until(() => runtime.tasks('two-episodes').comments.completed === 2);
});

test('selected discussion parts retain their own counters in each batch', async t => {
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone });
  runtime.plan('first', ['comments']);
  await until(() => runtime.tasks('first').comments.completed === 1);
  runtime.plan('only-danmaku', ['danmaku']);
  await until(() => runtime.tasks('only-danmaku').danmaku.completed === 1);
  assert.equal(runtime.tasks('only-danmaku').comments.status, 'skipped');
  assert.equal(runtime.tasks('first').danmaku.completed, 0);
});

test('429 puts one task into retry without counting an attempt or blocking the other lanes', async t => {
  const { RATE_LIMITED } = require('./request-signal');
  const retryAt = Date.now() + 60000;
  const runtime = await setup(t, {
    comments: async () => { throw Object.assign(new Error('cooling'), { code: RATE_LIMITED, retryAt }); },
    danmaku: async () => danmakuDone,
  });
  runtime.plan('cooling');
  await until(() => runtime.tasks('cooling').metadata.completed && runtime.tasks('cooling').danmaku.completed &&
    runtime.tasks('cooling').comments.status === 'retry');
  const { comments } = runtime.tasks('cooling');
  assert.equal(comments.retryAt, retryAt);
  assert.equal(comments.attempts, 0);
  assert.deepEqual(runtime.db().seriesTasks('cooling').get(sid).comments.errors,
    [{ code: 'UPSTREAM_RATE_LIMITED', count: 1, retryAt }]);
});

test('unsupported discussion reaches skipped without delaying third-party base data', async t => {
  const source = 'xifan', series = 'xifan:jiuzhou:253', vid = series + ':12';
  const runtime = await setup(t, { comments: assert.fail, danmaku: assert.fail }, series, source);
  runtime.plan('source-unsupported', undefined, [{ ...input, source, episodeId: vid }]);
  await until(() => currentArtifact(runtime.root, runtime.key('metadata', vid)));
  await until(() => runtime.tasks('source-unsupported').comments.skipped === 1 &&
    runtime.tasks('source-unsupported').danmaku.skipped === 1);
  assert.equal(runtime.lookups(), 0, 'the verified directory already supplied base fields');
});

test('a partial refresh leaves the previously verified discussion file available', async t => {
  let refreshing = false;
  const runtime = await setup(t, {
    comments: async () => commentsDone,
    danmaku: async () => refreshing
      ? { success: true, truncated: true, stop_reason: 'page_limit', items: [{ id: 'new', time: 3, text: 'partial' }] }
      : danmakuDone,
  });
  runtime.plan('complete', ['danmaku']);
  await until(() => runtime.tasks('complete').danmaku.completed === 1);
  const previous = runtime.key('danmaku');
  const file = path.join(runtime.root, previous.relative_path);
  const contents = await fs.readFile(file, 'utf8');
  refreshing = true;
  runtime.plan('partial-refresh', ['danmaku'], [{ ...input, refresh: true, legacy: true }]);
  await until(() => runtime.tasks('partial-refresh').danmaku.status === 'failed');
  assert.equal(runtime.tasks('partial-refresh').danmaku.completed, 0);
  assert.equal(await fs.readFile(file, 'utf8'), contents);
  assert.ok(currentArtifact(runtime.root, runtime.key('danmaku')));
});

test('timestamps survive reuse and a failed refresh, and are replaced after a new collection', async t => {
  let failureMode = false;
  const runtime = await setup(t, { base: async () => { if (failureMode) failure(); },
    comments: async () => commentsDone, danmaku: async () => danmakuDone });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  const initial = runtime.key('metadata');
  assert.match(initial.collected_at, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  runtime.plan('reuse', ['base']);
  assert.equal(runtime.tasks('reuse').metadata.completed, 1);
  assert.equal(runtime.lookups(), 1);
  assert.equal(runtime.key('metadata').collected_at, initial.collected_at);

  failureMode = true;
  runtime.plan('failed-refresh', ['base'], [{ ...input, refresh: true }]);
  await until(() => ['retry', 'failed'].includes(runtime.tasks('failed-refresh').metadata.status));
  assert.equal(runtime.key('metadata').collected_at, initial.collected_at);
  assert.equal(runtime.key('metadata').identity, initial.identity);

  failureMode = false;
  const failed = runtime.db().getBatch('failed-refresh');
  runtime.db().saveBatch({ ...failed, cancelledAt: Date.now() });
  runtime.plan('refresh', ['base'], [{ ...input, refresh: true }]);
  await until(() => runtime.tasks('refresh').metadata.completed === 1);
  assert.ok(runtime.key('metadata').collected_at > initial.collected_at);
  assert.notEqual(runtime.key('metadata').identity, initial.identity);
});

test('worker repairs a damaged registered inode and regenerates a missing metadata file', async t => {
  const forced = [];
  const runtime = await setup(t, { base: async ({ force }) => forced.push(Boolean(force)), comments: async () => commentsDone, danmaku: async () => danmakuDone });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  const initial = runtime.key('metadata');
  const file = path.join(runtime.root, initial.relative_path);
  const before = await fs.stat(file);
  await fs.writeFile(file, '{ truncated');
  assert.equal((await fs.stat(file)).ino, before.ino);
  runtime.plan('repair', ['base']);
  await until(() => runtime.tasks('repair').metadata.completed === 1);
  const repaired = runtime.key('metadata');
  assert.ok(currentArtifact(runtime.root, repaired));
  assert.notEqual(repaired.identity, initial.identity);
  assert.ok(repaired.collected_at > initial.collected_at);
  const contents = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(contents.episode_id, vid);
  assert.equal(contents.public.like_count, 4);

  await fs.unlink(file);
  runtime.plan('missing', ['base']);
  await until(() => runtime.tasks('missing').metadata.completed === 1);
  assert.ok(currentArtifact(runtime.root, runtime.key('metadata')));
  assert.ok(runtime.key('metadata').collected_at > repaired.collected_at);
  assert.deepEqual(forced, [false, true, true]);
});

for (const [label, modify] of [
  ['foreign ownership', (file, document) => fs.writeFile(file, JSON.stringify({ ...document, series_id: '123457' }))],
  ['valid external edit', (file, document) => fs.writeFile(file, JSON.stringify({ ...document, title: 'Edited externally' }))],
  ['replaced damaged inode', async file => {
    await fs.writeFile(file + '.external', '{"incomplete"');
    await fs.rename(file + '.external', file);
  }],
]) {
  test(`worker preserves metadata with ${label}`, async t => {
    const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone });
    runtime.plan('seed', ['base']);
    await until(() => runtime.tasks('seed').metadata.completed === 1);
    const initial = runtime.key('metadata');
    const file = path.join(runtime.root, initial.relative_path);
    await modify(file, JSON.parse(await fs.readFile(file, 'utf8')));
    const external = await fs.readFile(file, 'utf8');
    runtime.plan('repair', ['base']);
    await until(() => runtime.tasks('repair').metadata.status === 'failed');
    assert.equal(await fs.readFile(file, 'utf8'), external);
    assert.equal(runtime.key('metadata').status, 'invalid');
    assert.equal(runtime.key('metadata').collected_at, initial.collected_at);
    assert.equal(runtime.lookups(), 1);
  });
}

test('a concurrently replaced metadata target is preserved before atomic publication', async t => {
  let release, reached;
  const fetching = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const runtime = await setup(t, { base: async () => { reached(); await gate; },
    comments: async () => commentsDone, danmaku: async () => danmakuDone });
  runtime.plan('new-file', ['base']);
  await fetching;
  const file = path.join(runtime.root, sid, '1_' + vid + '_metadata.json');
  await fs.writeFile(file, 'external file created mid-request', { flag: 'wx' });
  release();
  await until(() => ['retry', 'failed'].includes(runtime.tasks('new-file').metadata.status));
  assert.equal(await fs.readFile(file, 'utf8'), 'external file created mid-request');
  assert.equal(runtime.key('metadata'), undefined);
});

test('a verified publication checkpoint recovers a replaced metadata inode after reopening SQLite', async t => {
  const { artifactFingerprint } = require('./artifact-files');
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  const initial = runtime.key('metadata');
  const file = path.join(runtime.root, initial.relative_path);
  const next = '2026-12-15T12:00:00.000Z';
  const document = { ...JSON.parse(await fs.readFile(file, 'utf8')), fetched_at: next };
  const backup = path.join(path.dirname(file), '.hg-metadata-abcd.tmp.previous');
  await fs.link(file, backup);
  await fs.writeFile(file + '.pending', JSON.stringify(document));
  const db = runtime.db();
  db.createBatch({ id: 'restart', root: runtime.root, phase: 'settled', paused: true,
    origin: { type: 'outputs', outputs: ['metadata'] } }, []);
  db.planOutputs('restart', sid, { metadataTotal: 1 }, [{ ...input, parts: ['base'], refresh: true }]);
  db.metadataCheckpoint({ batch: 'restart', series: sid, episode: vid }, 'base:publication', {
    relativePath: initial.relative_path, ...artifactFingerprint(await fs.stat(file + '.pending', { bigint: true })),
    ready: true, collectedAt: next, backup: path.relative(runtime.root, backup),
    previous: { size: initial.size, identity: JSON.parse(initial.identity) },
  });
  await fs.rename(file + '.pending', file);
  await runtime.stop();
  const reopened = runtime.open();
  const state = runtime.db();
  assert.equal(state.checkedArtifact(runtime.root, 'hongguo', sid, vid, 'metadata', 1), null);
  assert.deepEqual(runtime.key('metadata'), initial, 'pending replacement does not invalidate the old registration');
  state.saveBatch({ ...state.getBatch('restart'), paused: false });
  reopened.wake();
  await until(() => runtime.tasks('restart').metadata.completed === 1);
  assert.equal(runtime.lookups(), 1);
  assert.ok(currentArtifact(runtime.root, runtime.key('metadata')));
  assert.equal(runtime.key('metadata').collected_at, next);
  await assert.rejects(fs.stat(backup), { code: 'ENOENT' });
});

test('restart removes a committed publication backup without changing the delivered inode', async t => {
  const { artifactFingerprint, artifactRecord } = require('./artifact-files');
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  const initial = runtime.key('metadata');
  const file = path.join(runtime.root, initial.relative_path);
  const document = JSON.parse(await fs.readFile(file, 'utf8'));
  const backup = path.join(path.dirname(file), '.hg-metadata-abcd.tmp.previous');
  const temporary = path.join(path.dirname(file), '.hg-metadata-abcd.tmp');
  await fs.link(file, backup);
  await fs.writeFile(temporary, JSON.stringify({ ...document, title: 'Updated' }));
  const db = runtime.db();
  const row = { batch: 'committed', series: sid, episode: vid, part: 'base' };
  db.createBatch({ id: row.batch, root: runtime.root, phase: 'settled', paused: true,
    origin: { type: 'outputs', outputs: ['metadata'] } }, []);
  db.planOutputs(row.batch, sid, { metadataTotal: 1 }, [{ ...input, parts: ['base'], refresh: true }]);
  db.metadataCheckpoint(row, 'base:publication', {
    relativePath: initial.relative_path, ...artifactFingerprint(await fs.stat(temporary, { bigint: true })),
    ready: true, temporary: path.relative(runtime.root, temporary), backup: path.relative(runtime.root, backup),
    previous: { size: initial.size, identity: JSON.parse(initial.identity) },
  });
  // Stop after COMMIT, before the Worker has a chance to remove the old inode.
  await fs.rename(temporary, file);
  const entry = artifactRecord(runtime.root, file, { seriesId: sid, episodeId: vid, index: 1, kind: 'metadata' });
  db.saveMetadataPart(row, { status: 'completed', attempts: 0 }, [entry], true);
  assert.equal(runtime.checkpoint(row.batch, 'base:publication').committed, 1);
  await fs.stat(backup);
  await runtime.stop();
  runtime.open().wake();
  await until(() => !runtime.checkpoint(row.batch, 'base:publication'));
  assert.deepEqual(JSON.parse(runtime.key('metadata').identity), entry.identity);
  assert.equal(runtime.lookups(), 1);
  await assert.rejects(fs.stat(backup), { code: 'ENOENT' });
});

test('publication backup cleanup backs off without holding other work and retries without a new job', async t => {
  const nativeFs = require('node:fs');
  const unlink = nativeFs.unlinkSync;
  const timers = [];
  const schedule = global.setTimeout;
  const now = Date.now;
  let advance = 0;
  let failures = 0;
  const logs = [];
  t.mock.method(Date, 'now', () => now() + advance);
  t.mock.method(global, 'setTimeout', (callback, delay, ...args) => {
    if (delay >= 29000 && delay <= 120000) {
      timers.push({ callback, delay });
      return schedule(() => {}, delay).unref();
    }
    return schedule(callback, delay, ...args);
  });
  t.mock.method(nativeFs, 'unlinkSync', filename => {
    if (String(filename).endsWith('.tmp.previous') && failures < 2) {
      failures++;
      throw Object.assign(new Error('fixture backup busy'), { code: 'EBUSY' });
    }
    return unlink(filename);
  });
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone, log: (...args) => logs.push(args) });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  runtime.plan('refresh', ['base'], [{ ...input, refresh: true }], 'update');
  await until(() => logs.length === 1 && timers.length > 0);
  assert.equal(runtime.tasks('refresh').metadata.completed, 1);
  const publication = () => runtime.checkpoint('refresh', 'base:publication');
  const backup = path.join(runtime.root, publication().backup);
  await fs.stat(backup);

  runtime.plan('independent', ['base', 'comments', 'danmaku'], [{ ...input, episodeId: secondVid, episode: { vid_index: 2 } }]);
  await until(() => ['metadata', 'comments', 'danmaku'].every(kind => runtime.tasks('independent')[kind]?.completed === 1));
  assert.equal(failures, 1);
  assert.equal(logs.length, 1);

  const first = timers.at(-1);
  assert.ok(first.delay >= 29000 && first.delay <= 30000);
  advance += 30000;
  first.callback();
  await until(() => logs.length === 2 && timers.at(-1) !== first);
  const second = timers.at(-1);
  assert.ok(second.delay >= 119000 && second.delay <= 120000);
  await fs.stat(backup);
  advance += 120000;
  second.callback();
  await until(() => !publication());
  await assert.rejects(fs.stat(backup), { code: 'ENOENT' });
  assert.equal(logs.length, 2);
  assert.ok(currentArtifact(runtime.root, runtime.key('metadata')));
});

test('an unfinished standalone official comments file contributes its items during backfill', async t => {
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone });
  const directory = path.join(runtime.root, sid);
  await fs.mkdir(directory);
  const file = path.join(directory, `1_${vid}_comments.json`);
  const item = { id: 'previous', content: '已有评论' };
  await fs.writeFile(file, JSON.stringify({
    kind: 'comments', schema_version: 2, source: 'hongguo', series_id: sid, episode_id: vid, index: 1,
    comments: { status: 'partial', source: 'official', stop_reason: 'page_limit', items: [item] },
  }));
  runtime.plan('comments-only', ['comments']);
  await until(() => runtime.tasks('comments-only').comments.completed === 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).comments.items, [item]);
  assert.equal(runtime.lookups(), 0);
});

test('concurrent restartable updates share a refreshed artifact, while a later update fetches again', async t => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const fetching = new Promise(resolve => { entered = resolve; });
  t.after(release);
  let refreshCalls = 0;
  const runtime = await setup(t, {
    service: true,
    base: async ({ force }) => {
      if (force && ++refreshCalls === 1) {
        entered();
        await gate;
      }
    },
    comments: async () => commentsDone, danmaku: async () => danmakuDone,
  });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  const initial = runtime.key('metadata');
  const seedSummary = runtime.db().seriesTasks('seed').get(sid).metadata;
  const refreshed = [{ ...input, refresh: true }];
  runtime.plan('first-update', ['base'], refreshed, 'update');
  await fetching;
  assert.equal(runtime.key('metadata').identity, initial.identity);
  runtime.plan('overlapping-update', ['base'], refreshed, 'update');
  release();
  await until(() => runtime.tasks('first-update').metadata.completed === 1 &&
    runtime.tasks('overlapping-update').metadata.completed === 1);
  assert.equal(refreshCalls, 1);
  assert.notEqual(runtime.key('metadata').identity, initial.identity);
  await runtime.stop();
  runtime.open();
  runtime.plan('later-update', ['base'], refreshed, 'update');
  await until(() => runtime.tasks('later-update').metadata.completed === 1);
  assert.equal(refreshCalls, 2);
  assert.deepEqual(runtime.db().seriesTasks('seed').get(sid).metadata, seedSummary);
});

test('discussion refresh replaces old items and resumes only its own capture', async t => {
  let refresh = false;
  const resumed = new Set();
  const commentPage = (id, content) => ({ data_list: [{ comment: {
    comment_id: id, common: { status: 1, group_id: vid, content: { text: content } },
  } }] });
  const danmakuItem = id => ({ id, time: 1, text: id });
  const runtime = await setup(t, {
    async comments({ resume, checkpoint }) {
      if (!refresh) return { ...commentsDone, pages: [commentPage('1', 'old')] };
      if (!resume) {
        checkpoint({ pages: [commentPage('2', 'new first')], cursor: 2, stop_reason: 'page_limit' });
        return { ...commentsDone, stop_reason: 'page_limit' };
      }
      resumed.add('comments');
      assert.equal(resume.cursor, 2);
      return { ...commentsDone, pages: [...resume.pages, commentPage('3', 'new second')] };
    },
    async danmaku({ resume, checkpoint }) {
      if (!refresh) return { ...danmakuDone, items: [danmakuItem('old')] };
      if (!resume) {
        checkpoint({ items: [danmakuItem('first')], nextMs: 10, stop_reason: 'page_limit' });
        return { ...danmakuDone, truncated: true, stop_reason: 'page_limit' };
      }
      resumed.add('danmaku');
      assert.equal(resume.nextMs, 10);
      return { ...danmakuDone, items: [...resume.items, danmakuItem('second')] };
    },
  });
  runtime.plan('old', ['comments', 'danmaku']);
  await until(() => ['comments', 'danmaku'].every(part => runtime.tasks('old')[part].completed === 1));
  const previous = Object.fromEntries(['comments', 'danmaku'].map(part => [part, runtime.key(part)]));
  refresh = true;
  runtime.plan('refresh', ['comments', 'danmaku'], [{ ...input, refresh: true, resumeBatch: 'old' }], 'update');
  await until(() => ['comments', 'danmaku'].every(part => runtime.tasks('refresh')[part].completed === 1));
  assert.deepEqual([...resumed].sort(), ['comments', 'danmaku']);
  for (const [part, ids] of [['comments', ['2', '3']], ['danmaku', ['first', 'second']]]) {
    const row = runtime.key(part);
    const json = JSON.parse(await fs.readFile(path.join(runtime.root, row.relative_path), 'utf8'));
    assert.deepEqual(json[part].items.map(item => item.id), ids);
    assert.ok(row.collected_at > previous[part].collected_at);
  }
});

test('a SQLite COMMIT failure restores the previous inode and timestamp before retrying publication', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const logs = [];
  let sql;
  t.after(() => sql?.close());
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone, log: (...args) => logs.push(args) });
  runtime.plan('seed', ['base']);
  await until(() => runtime.tasks('seed').metadata.completed === 1);
  const initial = runtime.key('metadata');
  const file = path.join(runtime.root, initial.relative_path);
  const contents = await fs.readFile(file, 'utf8');
  sql = new DatabaseSync(path.join(runtime.root, 'state.sqlite'));
  sql.exec(`CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE fixture_commit_failure (id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_publish AFTER UPDATE OF identity ON artifacts WHEN new.identity!=old.identity
    BEGIN INSERT INTO fixture_commit_failure VALUES (1); END;`);
  runtime.plan('commit-retry', ['base'], [{ ...input, refresh: true }], 'update');
  await until(() => logs.some(args => args.join(' ').includes('FOREIGN KEY')));
  assert.equal(runtime.tasks('commit-retry').metadata.status, 'running');
  assert.deepEqual(runtime.key('metadata'), initial);
  assert.equal(await fs.readFile(file, 'utf8'), contents);
  assert.ok(currentArtifact(runtime.root, initial));
  assert.ok(runtime.checkpoint('commit-retry', 'base:publication'));
  sql.exec('DROP TRIGGER reject_publish');
  await runtime.stop();
  runtime.open().wake();
  await until(() => runtime.tasks('commit-retry').metadata.completed === 1);
  assert.equal(runtime.lookups(), 2);
  assert.ok(runtime.key('metadata').collected_at > initial.collected_at);
  assert.notEqual(runtime.key('metadata').identity, initial.identity);
  assert.deepEqual(await fs.readdir(path.dirname(file)), [path.basename(file)]);
});

test('programme publication replaces an invalid checkpoint with verified source data', async t => {
  const series = 'hema:123456';
  const runtime = await setup(t, { comments: async () => commentsDone, danmaku: async () => danmakuDone }, series, 'hema');
  const state = runtime.db();
  state.createBatch({ id: 'programme', root: runtime.root, phase: 'settled', paused: true,
    origin: { type: 'outputs', outputs: ['metadata'] } }, []);
  state.planOutputs('programme', series, {}, [{ source: 'hema', episodeId: '',
    detail: { series_id: series, tags: [], completion_status: 'completed',
      episodes: [{ vid: series + ':1', vid_index: 1 }] } }]);
  state.metadataCheckpoint({ batch: 'programme', series, episode: '' }, 'document',
    { kind: 'series', source: 'hema', series_id: series, catalog_status: 'error', episodes: [] });
  await runtime.stop();
  const worker = runtime.open();
  runtime.db().saveBatch({ ...runtime.db().getBatch('programme'), paused: false });
  worker.wake();
  await until(() => runtime.tasks('programme').metadata.completed === 1);
  const result = runtime.key('metadata', '');
  assert.ok(currentArtifact(runtime.root, result));
  const doc = JSON.parse(await fs.readFile(path.join(runtime.root, result.relative_path), 'utf8'));
  assert.equal(doc.catalog_status, 'available');
  assert.equal(doc.episodes[0].episode_id, series + ':1');
});

test('web token metadata verifies the player page and never submits tokens to numeric discussion APIs', async t => {
  const token = 'v1_AbCdEfGh1234';
  const runtime = await setup(t, { comments: assert.fail, danmaku: assert.fail });
  const calls = [];
  t.mock.method(require('axios'), 'get', async (url, options) => {
    calls.push([url, options.hgQueue]);
    return { data: 'window._ROUTER_DATA=' + JSON.stringify({ loaderData: { detail_page: {
      vid: token, seriesDetail: { series_id: sid, vid_list: [token] }, episodeSocialInfo: { episode_like_count: 10, reviews: { total_count: 2 } },
    } } }) + ';' };
  });
  runtime.plan('web', undefined, [{ ...input, episodeId: token }]);
  await until(() => currentArtifact(runtime.root, runtime.key('metadata', token)) &&
    runtime.tasks('web').comments.skipped === 1 && runtime.tasks('web').danmaku.skipped === 1);
  const doc = JSON.parse(await fs.readFile(path.join(runtime.root, runtime.key('metadata', token).relative_path)));
  assert.deepEqual(doc.public, { status: 'available', source: 'web', like_count: 10, comment_count: 2 });
  assert.deepEqual(calls, [[`https://hongguoduanju.com/player/${sid}/${token}`, 'metadata']]);
  const { readEpisodeMetadata } = require('./service-metadata');
  const live = await readEpisodeMetadata({ source: 'hongguo', seriesId: sid, episodeId: token });
  assert.deepEqual(live.public, doc.public);
  assert.equal(live.index, 1);
  assert.equal(calls.length, 2);
  await assert.rejects(readEpisodeMetadata({ source: 'hongguo', seriesId: sid, episodeId: 'v1_ZyXwVuTs5678' }),
    { code: 'PUBLIC_DETAILS_INVALID' });
  assert.equal(runtime.lookups(), 0);
});

test('programme JSON includes independent relations and retains valid sections across partial refresh', async t => {
  const runtime = await setup(t, { comments: assert.fail, danmaku: assert.fail });
  const albumId = '7123456789012345';
  const detail = { series_id: sid, related_album_id: albumId, novel: { book_id: '123456' }, episodes: [{ vid, vid_index: 1 }] };
  const series = { source: 'hongguo', episodeId: '', detail };
  const collection = { id: albumId, seasons: [{ series_id: sid, index: 1 }, { series_id: secondVid, index: 2 }] };
  const requests = [];
  t.mock.method(require('./openhongguo-source'), 'fetchSeriesRelations', async (id, options) => {
    requests.push([id, options.albumId]);
    return requests.length === 1
      ? { albumId, seasons: collection, album: { ...collection, description: '合集简介' },
        recommendations: { show_type: 160, cell_title: '相关作品', items: [
          { id: secondVid, title: '同系列' }, { id: '123456', title: '推荐' }] } }
      : { albumId, seasons: null, album: null, recommendations: { show_type: 160, items: [{ id: '654321', title: '新推荐' }] } };
  });
  t.mock.method(require('axios'), 'get', async () => ({ data: 'window._ROUTER_DATA=' + JSON.stringify({
    loaderData: { detail_page: { seriesDetail: { series_id: sid, series_name: '第一季' } } },
  }) + ';' }));
  runtime.plan('initial', ['base'], [series]);
  await until(() => currentArtifact(runtime.root, runtime.key('metadata', '')));
  const file = path.join(runtime.root, runtime.key('metadata', '').relative_path);
  const first = JSON.parse(await fs.readFile(file));
  assert.equal(first.related_works.seasons[1].series_id, secondVid);
  assert.equal(first.related_works.description, '合集简介');
  assert.ok(!Object.hasOwn(first, 'album'));
  assert.equal(first.recommendations.cell_title, '相关作品');
  assert.deepEqual(first.recommendations.items.map(row => row.id), ['123456']);
  assert.equal(first.novel.book_id, '123456');
  assert.deepEqual(requests, [[sid, albumId]]);
  runtime.plan('reuse', ['base'], [series]);
  await until(() => runtime.tasks('reuse').metadata.completed === 1);
  assert.equal(requests.length, 1);
  await sleep(5);
  runtime.plan('update', ['base'], [{ ...series, refresh: true }], 'update');
  await until(() => runtime.tasks('update').metadata.completed === 1);
  const second = JSON.parse(await fs.readFile(file));
  assert.equal(second.recommendations.items[0].id, '654321');
  assert.deepEqual(second.related_works, first.related_works);
  assert.ok(!Object.hasOwn(second, 'album'));
  assert.equal(requests.length, 2);
});

test('one upstream comment failure settles every linked service job without replaying the request', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  let requests = 0;
  const runtime = await setup(t, {
    service: true,
    comments: async () => { requests++; await gate; failure(); },
    danmaku: failure,
  });
  runtime.plan('initial', ['comments']);
  await until(() => requests === 1);
  runtime.plan('following', ['comments'], [{ ...input, refresh: true }], 'update');
  release();
  await until(() => runtime.tasks('initial').comments.failed && runtime.tasks('following').comments.failed);
  assert.equal(requests, 1);
});
