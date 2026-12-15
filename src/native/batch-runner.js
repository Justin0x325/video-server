const { safeErrorText } = require('./error-text');
const { RATE_LIMITED, MAX_TIMER_MS } = require('./hongguo-request-scheduler');

function checkpointCategoryPage(state, job, page) {
  const scan = job.scan;
  const seen = new Set();
  const additions = page.entries.filter(item => {
    if (seen.has(item.seriesId) || state.hasItem(job.id, item.seriesId)) return false;
    seen.add(item.seriesId);
    return true;
  });
  const remainingSlots = scan.maxSeries === null ? additions.length : scan.maxSeries - scan.roundSeries;
  const selected = additions.slice(0, remainingSlots);
  const remainder = additions.slice(selected.length);
  const roundPages = scan.roundPages + 1;
  const roundSeries = scan.roundSeries + selected.length;
  const duplicatePages = !scan.remainder && page.entries.length && !additions.length ? scan.duplicatePages + 1 : 0;
  const hasMore = remainder.length > 0 || page.hasMore;
  const stopReason = !hasMore ? 'end_of_catalog'
    : duplicatePages >= 3 ? 'repeated_pages'
      : roundSeries === scan.maxSeries ? 'series_limit'
        : roundPages === scan.maxPages ? 'page_limit' : null;
  const nextPage = remainder.length ? job.page : job.page + 1;
  state.appendBatchPage({ ...job, page: nextPage, phase: stopReason ? 'submit' : 'catalog', retryAt: null, error: null,
    scan: { ...scan, pagesScanned: scan.pagesScanned + (scan.remainder ? 0 : 1), roundPages, roundSeries,
      selected: scan.selected + selected.length, duplicatePages, stopReason, attempts: 0, error: null,
      nextPage: hasMore && stopReason !== 'repeated_pages' ? nextPage : null,
      remainder: remainder.length ? { entries: remainder, hasMore: page.hasMore } : null },
  }, selected.map(item => ({ item })));
}

function createBatchRunner({ state, canWork, capacity, readPage, readDetail, inspect, episodeDirectory, admit, onAdmitted, onChange, onFailure,
  isTemporary = () => false,
  now = Date.now, pageRetryDelay = 60000 }) {
  let running = null, timer = null, closed = false, lastBatchId;
  let wakeRequested = false;

  function deferBatch(job, error) {
    state.saveBatch({ ...job, retryAt: error.retryAt, error: safeErrorText(error.message) });
    onChange();
    return true;
  }

  async function step() {
    if (closed || !canWork()) return false;
    const slots = capacity();
    const metadataOnly = batch => batch.origin?.type === 'outputs' && !batch.origin.outputs.includes('media');
    const planning = batch => slots === 0 && !metadataOnly(batch) &&
      (batch.origin?.type === 'outputs' && batch.origin.outputs.includes('metadata') || batch.origin?.metadataIndependent);
    const jobs = state.listBatches().filter(batch => !batch.paused && !batch.cancelledAt && batch.phase !== 'settled'
      && !(batch.retryAt > now()) && (batch.phase !== 'submit' || slots > 0 || metadataOnly(batch)
        || planning(batch) && state.nextUnplannedItem?.(batch.id)));
    if (!jobs.length) return false;
    const last = jobs.findIndex(batch => batch.id === lastBatchId);
    const job = jobs[(last + 1) % jobs.length];
    if (!job) return false;
    lastBatchId = job.id;
    const ownsCheckpoint = () => {
      const current = state.getBatch(job.id);
      return !closed && current && !current.paused && !current.cancelledAt && current.run === job.run && current.phase === job.phase
        && current.controlRevision === job.controlRevision;
    };
    const stillCurrent = () => ownsCheckpoint() && canWork();
    if (job.phase === 'check') {
      const preview = { ...job.preview };
      const item = state.listItems(job.id, 1, preview.checked)[0];
      if (!item) {
        state.saveBatch({ ...job, phase: 'settled', preview: { ...preview, status: 'ready', finishedAt: now() } });
      } else {
        let pending = [];
        try {
          const result = await inspect(job, item, stillCurrent);
          if (!stillCurrent()) return false;
          pending = result.pending;
          for (const [key, value] of Object.entries(result.counts)) preview.counts[key] += value;
        } catch (error) {
          if (!stillCurrent()) return false;
          if (error?.code === RATE_LIMITED) return deferBatch(job, error);
          preview.seriesFailed++;
          preview.error = safeErrorText(error?.message || error);
        }
        preview.checked++;
        state.commitCheck({ ...job, preview, retryAt: null, error: null }, item, pending);
      }
      onChange();
      return true;
    }
    if (job.phase === 'catalog') {
      try {
        const page = job.scan?.remainder || await readPage(job, job.page);
        if (!stillCurrent()) return false;
        if (job.scan) checkpointCategoryPage(state, job, page);
        else {
          const pageKey = JSON.stringify(page.entries.map(item => item.seriesId).sort());
          if (page.entries.length && job.pageKey === pageKey) throw new Error('来源重复返回了已扫描的目录页');
          state.appendBatchPage({ ...job, phase: page.hasMore ? 'catalog' : 'submit',
            page: job.page + 1, pageKey, retryAt: null, error: null }, page.entries.map(item => ({ item })));
        }
      } catch (error) {
        if (!stillCurrent()) return false;
        if (error?.code === RATE_LIMITED) return deferBatch(job, error);
        const message = safeErrorText(error?.message || error);
        const attempts = job.scan ? job.scan.attempts + 1 : 0;
        if (job.scan && (attempts >= 4 || error?.code === 'INVALID_CATALOG')) {
          state.saveBatch({ ...job, phase: 'submit', retryAt: null, error: null,
            scan: { ...job.scan, attempts, stopReason: 'catalog_error', error: message, nextPage: job.page } });
        } else {
          state.saveBatch({ ...job, retryAt: now() + pageRetryDelay, error: message,
            ...(job.scan && { scan: { ...job.scan, attempts } }) });
        }
      }
      onChange();
      return true;
    }
    const entry = planning(job) ? state.nextUnplannedItem(job.id) : state.nextItem(job.id);
    if (!entry) {
      const { update, ...current } = job;
      const finishedAt = now();
      state.saveBatch({ ...current, phase: 'settled', finishedAt, error: null,
        ...(job.preview?.status === 'applying' && { preview: { ...job.preview, status: 'applied', appliedAt: finishedAt } }),
        ...(update && { lastUpdate: { ...update, checkedAt: finishedAt, failedSeries: state.countItems(job.id).failed } }) });
      onChange();
      return true;
    }
    try {
      if (!entry.detail) {
        entry.detail = await readDetail(entry.item, job, stillCurrent);
        if (!stillCurrent()) return false;
        episodeDirectory(entry.detail, entry.item.seriesId);
        // Preserve this episode order across a restart, even if the source has changed since admission.
        state.saveItem(job.id, { ...entry, status: 'pending' });
        if (planning(job)) { onChange(); return true; }
      }
      let { available } = episodeDirectory(entry.detail, entry.item.seriesId);
      let skipped = [];
      if (entry.confirmed) {
        const confirmed = new Map(entry.confirmed.episodes);
        const current = new Map(available.map(episode => [String(episode.vid), Number(episode.vid_index)]));
        skipped = entry.confirmed.episodes.filter(([vid, index]) => current.get(vid) !== index);
        available = available.filter(episode => confirmed.get(String(episode.vid)) === Number(episode.vid_index));
      }
      const limit = available.length ? capacity() : 1;
      if (limit < 1 || !stillCurrent()) return false;
      const episodes = available.slice(entry.offset, entry.offset + limit);
      const { taskIds, count, admissions, artifacts } = episodes.length ? await admit(job, entry, episodes, stillCurrent) : { taskIds: [], count: 0 };
      const current = state.getBatch(job.id);
      if (!current || current.run !== job.run) return false;
      const offset = entry.offset + episodes.length;
      const done = offset >= available.length;
      // Tasks are written first. Replaying an interrupted checkpoint only attaches their stable task IDs.
      state.commitItem(job.id, { ...entry, offset, detail: done ? null : entry.detail,
        status: done ? 'submitted' : 'pending' }, taskIds, count, admissions,
        done ? available.map(episode => Number(episode.vid_index)) : undefined, done ? skipped : undefined, artifacts);
      onAdmitted?.(job, taskIds);
    } catch (error) {
      if (!ownsCheckpoint()) return false;
      if (error?.code === RATE_LIMITED) return deferBatch(job, error);
      const storageFailure = error?.code === 'BATCH_STORAGE_ERROR' || error?.code === 'ENOSPC';
      if (storageFailure && job.origin?.type !== 'outputs') {
        state.saveBatch({ ...job, paused: true, error: safeErrorText(error?.message || error) });
      } else if (!canWork()) {
        return false;
      } else if ((storageFailure || (!entry.detail || job.retrySeries === entry.item.seriesId) && isTemporary(error))
        && (job.retrySeries !== entry.item.seriesId || job.seriesAttempts < 3)) {
        const attempts = job.retrySeries === entry.item.seriesId ? job.seriesAttempts + 1 : 1;
        state.saveBatch({ ...job, retrySeries: entry.item.seriesId, seriesAttempts: attempts,
          retryAt: now() + attempts * pageRetryDelay, error: safeErrorText(error?.message || error) });
      } else {
        state.saveItem(job.id, { ...entry, detail: null, status: 'failed', error: safeErrorText(error?.message || error) });
        state.saveBatch({ ...job, retryAt: null, retrySeries: null, seriesAttempts: 0, error: null });
      }
    }
    onChange();
    return true;
  }

  function schedule(delay = 0) {
    if (closed || running || timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (closed || !canWork()) return;
      running = step().then(more => {
        running = null;
        const poll = more || wakeRequested;
        wakeRequested = false;
        if (poll) schedule(50);
        else {
          const deadlines = state.listBatches().filter(job => !job.paused && !job.cancelledAt && job.retryAt > now()).map(job => job.retryAt);
          if (deadlines.length) schedule(Math.max(0, Math.min(...deadlines) - now()));
        }
      }).catch(error => { running = null; wakeRequested = false; onFailure(error); });
    }, Math.min(delay, MAX_TIMER_MS));
    timer.unref?.();
  }
  return {
    step,
    wake() {
      clearTimeout(timer); timer = null;
      if (running) wakeRequested = true;
      else schedule();
    },
    stop() { closed = true; wakeRequested = false; clearTimeout(timer); timer = null; return running; },
    reopen() { closed = false; schedule(); },
  };
}

module.exports = { createBatchRunner };
