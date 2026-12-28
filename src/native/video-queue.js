// SPDX-License-Identifier: GPL-3.0-only
// Only the SQLite queue determines eligibility. The worker owns path and proxy constraints.
const VIDEO = "json_extract(payload,'$.queue') IS NOT 'metadata'";
const pending = "json_extract(payload,'$.status')='pending'";
const retry = "json_extract(payload,'$.status')='failed' AND json_extract(payload,'$.retryAt')>0";
const waiting = `${VIDEO} AND (${pending} OR (${retry}))`;

function createVideoQueue(db, transaction, save) {
  db.exec(`CREATE INDEX IF NOT EXISTS video_waiting ON download_tasks(id) WHERE ${waiting}`);
  const count = db.prepare(`SELECT id FROM download_tasks WHERE ${waiting} AND ${pending}`);
  // Preserve each programme's positions in the queue while restoring episode order after retries.
  const ready = db.prepare(`WITH candidates AS (
    SELECT id,rowid AS position,COALESCE(json_extract(payload,'$.hongguoInfo.series_id'),id) AS series,
      CAST(json_extract(payload,'$.hongguoInfo.vid_index') AS INTEGER) AS episode
    FROM download_tasks WHERE ${waiting} AND (${pending} OR json_extract(payload,'$.retryAt')<=?)
  ), slots AS (
    SELECT series,position,row_number() OVER (PARTITION BY series ORDER BY position) AS n FROM candidates
  ), episodes AS (
    SELECT id,series,row_number() OVER (PARTITION BY series ORDER BY episode,position) AS n FROM candidates
  ) SELECT episodes.id FROM slots JOIN episodes USING(series,n) ORDER BY slots.position`);
  const read = db.prepare(`SELECT payload FROM download_tasks WHERE id=? AND ${waiting}
    AND (${pending} OR json_extract(payload,'$.retryAt')<=?)`);
  const timers = db.prepare(`SELECT id,json_extract(payload,'$.retryAt') AS at FROM download_tasks
    WHERE ${waiting} AND ${retry} AND json_extract(payload,'$.retryAt')>? ORDER BY at`);
  return {
    pending(held) {
      let total = 0;
      for (const { id } of count.iterate()) if (!held?.has(id)) total++;
      return total;
    },
    nextRetry(now, held) {
      for (const { id, at } of timers.iterate(now)) if (!held?.has(id)) return at;
      return Infinity;
    },
    next(now, eligible) {
      for (const { id } of ready.iterate(now)) if (eligible(id)) return id;
    },
    claim(id, now) {
      return transaction(() => {
        const row = read.get(id, now);
        if (!row) return null;
        const task = JSON.parse(row.payload);
        Object.assign(task, { status: 'downloading', cancelled: false, progress: 0, receivedBytes: 0, totalBytes: 0 });
        delete task.retryAt;
        delete task.error;
        delete task.errorCode;
        save(task);
        return task;
      });
    },
  };
}

module.exports = { createVideoQueue, VIDEO };
