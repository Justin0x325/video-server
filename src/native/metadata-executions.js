// SPDX-License-Identifier: GPL-3.0-only
const { randomUUID } = require('node:crypto');
const { collectionError, partForType } = require('./collection-state');

// All writes run inside the caller's planning or completion transaction.
function createMetadataExecutions(db) {
  const active = "json_extract(payload,'$.queue')='metadata' AND json_extract(payload,'$.active')=1";
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS metadata_active_target
    ON download_tasks(json_extract(payload,'$.target')) WHERE ${active}`);
  const find = db.prepare(`SELECT payload FROM download_tasks WHERE ${active} AND json_extract(payload,'$.target')=?`);
  const read = db.prepare('SELECT payload FROM download_tasks WHERE id=?');
  const write = db.prepare(`INSERT INTO download_tasks(id,payload) VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`);
  const consumers = db.prepare('SELECT * FROM collection_work_items WHERE execution_id=?');
  const attach = db.prepare(`UPDATE collection_work_items SET execution_id=?,status=?,attempts=?,retry_at=?,error=?,error_code=?
    WHERE batch_id=? AND source=? AND series_id=? AND data_type=? AND episode_id=?`);
  const moveCheckpoint = db.prepare(`UPDATE output_checkpoints SET batch=? WHERE batch=? AND series=? AND episode=?
    AND (part=? OR part=? || ':partial' OR (episode='' AND part='document'))`);
  const recover = db.prepare(`UPDATE download_tasks SET payload=json_set(payload,'$.status','pending',
    '$.revision',json_extract(payload,'$.revision')+1) WHERE ${active} AND json_extract(payload,'$.status')='running'`);

  function bind(job, source, series, type, episode, index, refresh, previous) {
    const target = JSON.stringify([job.root, source, series, type, episode, index]);
    const existing = find.get(target);
    const task = existing ? JSON.parse(existing.payload) : {
      id: randomUUID(), queue: 'metadata', target, owner: job.id, active: true, revision: 0,
      status: previous?.status || 'pending', attempts: previous?.attempts || 0, retryAt: previous?.retry_at || 0,
      error: previous?.error || null, errorCode: previous?.error_code || null,
    };
    // Publication receipts keep their original batch for existing Python readers.
    if (previous && !existing) {
      const part = partForType(type);
      moveCheckpoint.run(task.id, job.id, series, episode, part, part);
    }
    if (!existing || refresh && !task.refresh) {
      task.refresh = !!refresh;
      write.run(task.id, JSON.stringify(task));
    }
    attach.run(task.id, task.status, task.attempts, task.retryAt, task.error, task.errorCode,
      job.id, source, series, type, episode);
  }

  function advance(row, work, result) {
    if (row.execution_id && row.execution_id !== work.execution_id) return null;
    if (!work.execution_id) return [work];
    const task = JSON.parse(read.get(work.execution_id).payload);
    if (!task.active || row.revision != null && row.revision !== task.revision) return null;
    if (result.status === 'running' && (task.status === 'running' || task.retryAt > Date.now())) return null;
    task.revision++;
    task.status = result.status;
    task.attempts = result.attempts || 0;
    task.retryAt = result.retryAt || 0;
    task.error = result.error || null;
    task.errorCode = collectionError(result);
    task.active = ['pending','running','retry'].includes(task.status) || task.status === 'partial' && task.retryAt > 0;
    write.run(task.id, JSON.stringify(task));
    return consumers.all(task.id);
  }

  function current(row) {
    if (row.revision == null) return true;
    const task = JSON.parse(read.get(row.execution_id).payload);
    return task.active && task.revision === row.revision;
  }

  return { bind, advance, current, recover: () => recover.run() };
}

module.exports = { createMetadataExecutions };
