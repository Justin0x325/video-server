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
  t.mock.method(provider, 'fetchAppEpisodeDetails', async (_series, options) => {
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
    const worker = createOutputMetadataWorker({ state, root, signal: controller.signal, isEnabled: () => true, log: assert.fail });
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
      state.createBatch({ id: batch, root, operation, createdAt: Date.now(), phase: 'settled', origin: { type: 'outputs', outputs: ['metadata'] } }, []);
      state.planOutputs(batch, series, { metadataTotal: items.length }, items.map(item => ({ ...item, parts })));

      active.worker.wake();
    },
    key: (type, id = vid) => state.getArtifact(source, series, id, type),
    tasks: batch => state.batchTasks(batch),
    row: (batch, id = vid) => state.getMetadataWork(batch, series, id),
    checkpoint: (batch, part) => state.metadataCheckpoint({ batch, series, episode: vid }, part),
  };
}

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
  await until(() => runtime.tasks('partial-refresh').danmaku.status === 'partial');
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
  await fs.writeFile(file + '.pending', JSON.stringify(document));
  const db = runtime.db();
  db.createBatch({ id: 'restart', root: runtime.root, phase: 'settled', paused: true,
    origin: { type: 'outputs', outputs: ['metadata'] } }, []);
  db.planOutputs('restart', sid, { metadataTotal: 1 }, [{ ...input, parts: ['base'], refresh: true }]);
  db.metadataCheckpoint({ batch: 'restart', series: sid, episode: vid }, 'base:publication', {
    relativePath: initial.relative_path, ...artifactFingerprint(await fs.stat(file + '.pending', { bigint: true })),
    ready: true, collectedAt: next,
  });
  await fs.rename(file + '.pending', file);
  await runtime.stop();
  const reopened = runtime.open();
  const state = runtime.db();
  state.saveBatch({ ...state.getBatch('restart'), paused: false });
  reopened.wake();
  await until(() => runtime.tasks('restart').metadata.completed === 1);
  assert.equal(runtime.lookups(), 1);
  assert.ok(currentArtifact(runtime.root, runtime.key('metadata')));
  assert.equal(runtime.key('metadata').collected_at, next);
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
