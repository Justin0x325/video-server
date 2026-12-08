// SPDX-License-Identifier: GPL-3.0-only
const { RATE_LIMITED, MAX_TIMER_MS } = require('./hongguo-request-scheduler');
const RETRY_DELAYS = [30_000, 120_000, 300_000];

function createMetadataQueue({ signal, run, save, report, now = Date.now, retryDelays = RETRY_DELAYS }) {
  const pending = new Map();
  const running = new Map();
  let timer;

  function current(entry) {
    const { task, file, identity } = entry;
    return !signal.aborted && task.status === 'completed' && task.savePath === file && task.fileIdentity === identity;
  }

  async function process(entry) {
    const { task, context } = entry;
    let failure;
    try { await run(task, context); }
    catch (error) { failure = error; }
    if (!current(entry)) return;
    if (!failure) {
      save(task, { status: 'completed' });
      return;
    }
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
      void process(entry).catch(error => report(entry.task, error, 'storage_error')).finally(() => {
        running.delete(file);
        pump();
      });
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
      if (['completed', 'failed'].includes(task.metadata?.status)) {
        if (!audit) return false;
        save(task, { status: 'pending' });
      }
      pending.set(file, { task, file, identity: task.fileIdentity, context });
      if (running.size < 2) pump();
      return true;
    },
  };
}

module.exports = { createMetadataQueue };
