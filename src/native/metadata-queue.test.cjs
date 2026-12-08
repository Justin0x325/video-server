const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createMetadataQueue, createMetadataDeliveryQueue, METADATA_BASE_MISSING } = require('./metadata-queue');
const { RATE_LIMITED } = require('./hongguo-request-scheduler');

async function until(predicate) {
  for (let index = 0; index < 100; index++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('Metadata queue did not reach the expected state');
}

test('metadata retries persist and completed tasks wait for an explicit audit', async () => {
  const task = { status: 'completed', savePath: '/output/a.mp4', metadata: { status: 'pending' } };
  const controller = new AbortController();
  const statuses = [];
  let attempts = 0;
  const queue = createMetadataQueue({ signal: controller.signal, retryDelays: [5],
    async run() { if (++attempts === 1) throw new Error('temporary failure'); },
    save(item, metadata) { item.metadata = metadata; statuses.push(metadata.status); }, report() {},
  });
  assert.equal(queue.enqueue(task), true);
  await until(() => task.metadata.status === 'completed' && queue.size === 0);
  assert.deepEqual(statuses, ['retry', 'completed']);
  assert.equal(queue.enqueue(task), false);
  assert.equal(queue.enqueue(task, { audit: true }), true);
  await until(() => task.metadata.status === 'completed');
  assert.deepEqual(statuses, ['retry', 'completed', 'pending', 'completed']);
  controller.abort();
});

test('metadata waits for the upstream cooldown without incrementing attempts', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const task = { status: 'completed', savePath: '/output/limited.mp4', metadata: { status: 'pending', attempts: 2 } };
  const retryAt = Date.now() + 60_000;
  const queue = createMetadataQueue({ signal: controller.signal,
    async run() { throw Object.assign(new Error('upstream limited'), { code: RATE_LIMITED, retryAt }); },
    save(item, metadata) { item.metadata = metadata; }, report() {},
  });
  queue.enqueue(task);
  await until(() => task.metadata.status === 'retry');
  assert.equal(task.metadata.attempts, 2);
  assert.equal(task.metadata.retryAt, retryAt);
});

test('shutdown leaves the checkpoint intact and an old result cannot finish a new video', async () => {
  const first = { status: 'completed', savePath: '/output/a.mp4', fileIdentity: {}, metadata: { status: 'pending' } };
  const second = { status: 'completed', savePath: '/output/b.mp4', fileIdentity: {}, metadata: { status: 'pending' } };
  const controller = new AbortController();
  const release = new Map();
  const queue = createMetadataQueue({ signal: controller.signal,
    run(task) { return new Promise(resolve => release.set(task.savePath, resolve)); },
    save(item, metadata) { item.metadata = metadata; }, report() {},
  });
  queue.enqueue(first);
  queue.enqueue(second);
  first.fileIdentity = {};
  release.get(first.savePath)();
  await until(() => queue.size === 1);
  controller.abort();
  release.get(second.savePath)();
  await until(() => queue.size === 0);
  assert.equal(first.metadata.status, 'pending');
  assert.equal(second.metadata.status, 'pending');
});

test('base delivery progresses while discussion workers are busy and restarts from the saved stage', async t => {
  const controller = new AbortController();
  const restart = new AbortController();
  t.after(() => { controller.abort(); restart.abort(); });
  const task = (name, supportsDiscussion = true) => ({ status: 'completed', savePath: `/output/${name}.mp4`,
    metadata: { status: 'pending' }, supportsDiscussion });
  const first = task('first'), second = task('second'), third = task('third'), otherSource = task('other', false);
  const started = [];
  const blocked = Promise.withResolvers();
  const deps = { save(item, metadata) { item.metadata = metadata; }, report() {},
    needsDetails: item => item.supportsDiscussion };
  const queue = createMetadataDeliveryQueue({ ...deps, signal: controller.signal,
    async run(item, context, stage) {
      if (stage === 'details') {
        assert.deepEqual(item.metadata, { status: 'pending', stage: 'details' });
        assert.equal(context, 'audit context');
        started.push(item);
        await blocked.promise;
      }
    },
  });
  for (const item of [first, second, third, otherSource]) queue.enqueue(item, { context: 'audit context' });
  await until(() => third.metadata.stage === 'details' && otherSource.metadata.status === 'completed');
  assert.deepEqual(started, [first, second]);
  controller.abort();
  blocked.resolve();
  const restored = JSON.parse(JSON.stringify(third));
  const resumed = [];
  const restarted = createMetadataDeliveryQueue({ ...deps, signal: restart.signal,
    async run(_item, _context, stage) { resumed.push(stage); },
  });
  restarted.enqueue(restored);
  await until(() => restored.metadata.status === 'completed');
  assert.deepEqual(resumed, ['details']);
});

test('missing basic JSON sends the task back to the base queue', async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const task = { status: 'completed', savePath: '/output/missing.mp4', metadata: { status: 'pending', stage: 'details' } };
  const stages = [];
  const queue = createMetadataDeliveryQueue({ signal: controller.signal, needsDetails: () => true,
    save(item, metadata) { item.metadata = metadata; }, report() {},
    async run(_item, _context, stage) {
      stages.push(stage);
      if (stages.length === 1) throw Object.assign(new Error('missing'), { code: METADATA_BASE_MISSING });
    },
  });
  queue.enqueue(task);
  await until(() => task.metadata.status === 'completed');
  assert.deepEqual(stages, ['details', 'base', 'details']);
});
