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

async function setup(t, handlers) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hg-split-metadata-'));
  let state;
  let active;
  let lookups = 0;
  t.mock.method(provider, 'fetchAppEpisodeDetails', async () => {
    lookups++;
    return { series_id: sid, episodes: [{ vid, vid_index: 1, like_count: 4 }] };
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
    plan: (batch, parts) => {
      state.planOutputs(batch, sid, { metadataTotal: 1 }, [{ ...input, parts }]);
      active.worker.wake();
    },
    key: type => state.getArtifact('hongguo', sid, vid, type),
    row: batch => state.metadataWork({ batch, series: sid })[0],
    checkpoint: (batch, part) => state.metadataCheckpoint({ batch, series: sid, episode: vid }, part),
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
  await until(() => runtime.checkpoint('first', 'comments'));
  assert.ok(currentArtifact(runtime.root, runtime.key('metadata')));
  await runtime.stop();
  runtime.open().wake();
  await until(() => runtime.row('first').status === 'completed');
  assert.equal(continued, true);
  assert.equal(runtime.lookups(), 1);
  assert.equal(runtime.checkpoint('first', 'comments'), null);
});
