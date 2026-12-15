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
  t.mock.method(provider, 'fetchAppEpisodeDetails', async () => {
    lookups++;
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
    root, open, stop, lookups: () => lookups,
    plan: (batch, parts, items = [input]) => {
      state.createBatch({ id: batch, phase: 'settled', origin: { type: 'outputs', outputs: ['metadata'] } }, []);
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
