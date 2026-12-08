// SPDX-License-Identifier: GPL-3.0-only
const { RATE_LIMITED, MAX_TIMER_MS } = require('./hongguo-request-scheduler');
const RETRY_DELAYS = [30_000, 120_000, 300_000];
const METADATA_BASE_MISSING = 'METADATA_BASE_MISSING';

function createMetadataQueue({ signal, run, save, report, recover, now = Date.now, retryDelays = RETRY_DELAYS }) {
  const pending = new Map();
  const running = new Map();
  let timer;

  function current(entry) {
    const { task, file, identity } = entry;
    return !signal.aborted && task.status === 'completed' && task.savePath === file && task.fileIdentity === identity;
  }

  async function process(entry) {
    const { task, context } = entry;
    let outcome, failure;
    try { outcome = await run(task, context); }
    catch (error) { failure = error; }
    running.delete(entry.file);
    if (!current(entry)) return;
    if (!failure) {
      save(task, outcome?.status === 'skipped' ? outcome : { status: 'completed' }, context);
      return;
    }
    if (recover?.(task, failure, context)) return;
    if (failure.code === RATE_LIMITED) {
      save(task, { ...task.metadata, status: 'retry', error: failure.message, retryAt: failure.retryAt });
      pending.set(entry.file, entry);
      return;
    }
    const attempts = (task.metadata?.attempts || 0) + 1;
    const delay = failure.retryable === false ? undefined : retryDelays[attempts - 1];
    const status = delay === undefined ? 'failed' : 'retry';
    save(task, { status, attempts, error: String(failure.message || failure),
      ...(delay !== undefined && { retryAt: now() + delay }) });
    if (status === 'retry') pending.set(entry.file, entry);
    report(task, failure, status);
  }

  function pump() {
    clearTimeout(timer);
    if (signal.aborted || running.size >= 2) return;
    let earliest = Infinity;
    for (const [file, entry] of pending) {
      if (!current(entry)) { pending.delete(file); continue; }
      if (running.has(file)) continue;
      const retryAt = entry.task.metadata?.retryAt || 0;
      if (retryAt > now()) { earliest = Math.min(earliest, retryAt); continue; }
      pending.delete(file);
      running.set(file, entry);
      void process(entry).catch(error => report(entry.task, error, 'storage_error')).finally(pump);
      if (running.size >= 2) return;
    }
    if (earliest < Infinity) {
      timer = setTimeout(pump, Math.min(MAX_TIMER_MS, Math.max(0, earliest - now())));
      timer.unref?.();
    }
  }

  signal.addEventListener('abort', () => { clearTimeout(timer); pending.clear(); }, { once: true });
  return {
    get size() { return pending.size + running.size; },
    enqueue(task, { audit = false, context } = {}) {
      const file = task.savePath;
      if (signal.aborted || task.status !== 'completed' || !file) return false;
      const sameVideo = entry => entry?.task === task && entry.identity === task.fileIdentity;
      if (sameVideo(running.get(file)) || sameVideo(pending.get(file))) return false;
      const status = task.metadata?.status;
      const terminal = ['completed', 'failed', 'skipped'].includes(status);
      if (terminal && !audit) return false;
      if (terminal || !status) save(task, { status: 'pending' });
      pending.set(file, { task, file, identity: task.fileIdentity, context });
      if (running.size < 2) pump();
      return true;
    },
  };
}

function createMetadataDeliveryQueue({ signal, run, save, report, needsDetails }) {
  const details = createMetadataQueue({ signal, report,
    run: (task, context) => run(task, context, 'details'),
    save: (task, metadata) => save(task, { ...metadata, stage: 'details' }),
    recover(task, error, context) {
      if (error.code !== METADATA_BASE_MISSING) return false;
      save(task, { status: 'pending' });
      base.enqueue(task, { context });
      return true;
    },
  });
  const base = createMetadataQueue({ signal, report,
    run: (task, context) => run(task, context, 'base'),
    save(task, metadata, context) {
      if (metadata.status === 'completed' && needsDetails(task)) {
        save(task, { status: 'pending', stage: 'details' });
        details.enqueue(task, { context });
      } else save(task, metadata);
    },
  });
  return {
    enqueue(task, options) {
      // Audit completed deliveries from the base stage so missing sidecars can be rebuilt.
      const needsAudit = options?.audit && ['completed', 'skipped'].includes(task.metadata?.status);
      const queue = task.metadata?.stage === 'details' && !needsAudit ? details : base;
      return queue.enqueue(task, options);
    },
  };
}

module.exports = { createMetadataQueue, createMetadataDeliveryQueue, METADATA_BASE_MISSING };
