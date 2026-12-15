// SPDX-License-Identifier: GPL-3.0-only
const { selectionSource } = require('./selection-model.mjs');

const TYPES = ['media', 'metadata', 'comments', 'danmaku'];
const typeFor = part => part === 'base' ? 'metadata' : part;
const activeWork = "status IN ('pending','running','retry') OR (status='partial' AND retry_at>0)";
const emptyProgress = () => ({ target: 0, completed: 0, failed: 0, partial: 0, pending: 0, running: 0, skipped: 0 });
const active = status => ['pending', 'running', 'retry'].includes(status);

const partForType = type => type === 'metadata' ? 'base' : type;
const outputsForTypes = types => ['media', 'metadata'].filter(output =>
  types.some(type => (type === 'media' ? 'media' : 'metadata') === output));

function outputTaskTypes(origin, seriesId) {
  const scope = origin.selection?.[seriesId];
  const requested = origin.typesBySeries?.[seriesId] || TYPES;
  return TYPES.filter(type => {
    if (!requested.includes(type) || !origin.outputs.includes(type === 'media' ? 'media' : 'metadata')) return false;
    if (!scope) return true;
    if (type === 'media') return scope.media.length > 0;
    return type === 'metadata' && scope.seriesMetadata ||
      scope.metadata.some(item => !item.parts || item.parts.includes(partForType(type)));
  });
}

function taskStatus(counts, retryAt, preparing, held, error) {
  if (held) return held;
  if (counts.running) return 'running';
  if (counts.pending || preparing) return retryAt ? 'retry' : 'pending';
  if (counts.failed || counts.partial || error) return counts.completed || counts.partial ? 'partial' : 'failed';
  return counts.skipped && counts.skipped === counts.target ? 'skipped' : 'completed';
}

function createCollectionState(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS series_tasks (
    batch_id TEXT NOT NULL, source TEXT NOT NULL, series_id TEXT NOT NULL,
    data_type TEXT NOT NULL CHECK (data_type IN ('media','metadata','comments','danmaku')),
    status TEXT NOT NULL DEFAULT 'pending', progress TEXT NOT NULL DEFAULT '{}',
    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, error TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0, reused TEXT NOT NULL DEFAULT '{}',
    context TEXT NOT NULL DEFAULT '{}', details TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (batch_id,source,series_id,data_type)
  );
  CREATE TABLE IF NOT EXISTS collection_work_items (
    batch_id TEXT NOT NULL, source TEXT NOT NULL, series_id TEXT NOT NULL, data_type TEXT NOT NULL,
    target_scope TEXT NOT NULL CHECK (target_scope IN ('series','episode')),
    episode_id TEXT NOT NULL DEFAULT '', episode_index INTEGER, media_task_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0, error TEXT,
    CHECK ((target_scope='series' AND episode_id='' AND data_type='metadata') OR (target_scope='episode' AND episode_id<>'')),
    PRIMARY KEY (batch_id,source,series_id,data_type,target_scope,episode_id),
    FOREIGN KEY (batch_id,source,series_id,data_type) REFERENCES series_tasks(batch_id,source,series_id,data_type)
  );
  CREATE INDEX IF NOT EXISTS collection_due ON collection_work_items(data_type,retry_at) WHERE ${activeWork};
  CREATE INDEX IF NOT EXISTS collection_metadata_item ON collection_work_items(batch_id,series_id,episode_id) WHERE data_type!='media';
  CREATE INDEX IF NOT EXISTS collection_target ON collection_work_items(source,series_id,data_type,episode_id);
  CREATE INDEX IF NOT EXISTS collection_media ON collection_work_items(media_task_id) WHERE media_task_id IS NOT NULL;
  `);
  const parentWhere = 'batch_id=? AND source=? AND series_id=? AND data_type=?';
  const childWhere = parentWhere + ' AND target_scope=? AND episode_id=?';
  const add = db.prepare('INSERT OR IGNORE INTO series_tasks(batch_id,source,series_id,data_type) VALUES (?,?,?,?)');
  const parent = db.prepare(`SELECT * FROM series_tasks WHERE ${parentWhere}`);
  const group = db.prepare(`SELECT target_scope,status,COUNT(*) AS count,MAX(attempts) AS attempts,
    MIN(NULLIF(retry_at,0)) AS retry_at,MIN(error) AS error FROM collection_work_items WHERE ${parentWhere}
    GROUP BY target_scope,status,retry_at>0`);
  const write = db.prepare(`UPDATE series_tasks SET status=?,progress=?,attempts=?,retry_at=?,error=?,updated_at=?,details=? WHERE ${parentWhere}`);
  const setContext = db.prepare(`UPDATE series_tasks SET context=? WHERE ${parentWhere}`);
  const setReuse = db.prepare(`UPDATE series_tasks SET reused=? WHERE ${parentWhere}`);
  const child = db.prepare(`SELECT * FROM collection_work_items WHERE ${childWhere}`);
  const addWork = db.prepare(`INSERT OR IGNORE INTO collection_work_items
    (batch_id,source,series_id,data_type,target_scope,episode_id,episode_index,media_task_id) VALUES (?,?,?,?,?,?,?,?)`);
  const updateWork = db.prepare(`UPDATE collection_work_items SET status=?,attempts=?,retry_at=?,error=?,
    media_task_id=COALESCE(?,media_task_id),episode_index=COALESCE(?,episode_index) WHERE ${childWhere}`);
  const dropWork = db.prepare(`DELETE FROM collection_work_items WHERE ${childWhere}`);
  const legacyMetadata = db.prepare(`SELECT episode,status,COUNT(*) AS count,MIN(NULLIF(retry_at,0)) AS retry_at,MIN(error) AS error
    FROM output_metadata WHERE batch=? AND series=? GROUP BY episode='',status`);
  const legacyMediaMetadata = db.prepare(`WITH delivered(id) AS (
      SELECT media_task_id FROM collection_work_items WHERE ${parentWhere} AND status='completed'
      UNION SELECT value FROM json_each(?)
    )
    SELECT CASE WHEN m.status='failed' AND m.parts IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(m.parts)
        WHERE json_extract(value,'$.status') NOT IN ('completed','skipped') AND NOT (json_extract(value,'$.status')='partial'
          AND COALESCE(json_extract(value,'$.retryAt'),0)=0 AND COALESCE(json_extract(value,'$.attempts'),0)=0)) THEN 'completed'
      WHEN m.status IS NOT NULL THEN m.status
      WHEN done.metadata IS NOT NULL THEN json_extract(done.metadata,'$.status')
      WHEN json_extract(t.payload,'$.status')='completed' THEN json_extract(t.payload,'$.metadata.status') END AS status,COUNT(*) AS count
    FROM delivered JOIN download_tasks AS t ON t.id=delivered.id
    LEFT JOIN download_batch_task_completions AS done ON done.batch=? AND done.task=t.id
    LEFT JOIN output_metadata AS m ON m.batch=? AND m.series=? AND m.episode=CAST(json_extract(t.payload,'$.hongguoInfo.vid') AS TEXT)
    GROUP BY 1`);
  const batchTasks = db.prepare('SELECT * FROM series_tasks WHERE batch_id=? ORDER BY series_id, data_type');
  const sourceFor = (series, source) => source || selectionSource(series) || 'hongguo';
  const key = (batch, source, series, type) => [batch, sourceFor(series, source), series, type];
  const target = (id, episode) => [...id, episode ? 'episode' : 'series', episode];

  function refresh(id) {
    const row = parent.get(...id);
    if (!row) return;
    const [batch, , series, type] = id;
    const context = JSON.parse(row.context);
    const reuse = Object.keys(JSON.parse(row.reused));
    const progress = emptyProgress();
    progress.target = progress.completed = reuse.length;
    const episodeStatuses = {};
    const reusedEpisodes = reuse.filter(Boolean).length;
    if (reusedEpisodes) episodeStatuses.completed = reusedEpisodes;
    let retryAt = 0, attempts = 0, error, retrying = 0, held = 0;
    for (const work of group.all(...id)) {
      const { status, count, retry_at } = work;
      const field = status === 'held' || status === 'retry' || retry_at && ['failed', 'stopped', 'partial'].includes(status) ? 'pending'
        : status === 'downloading' ? 'running' : ['stopped', 'cancelled'].includes(status) ? 'failed' : status;
      progress.target += count;
      progress[field] += count;
      if (work.target_scope === 'episode') episodeStatuses[status] = (episodeStatuses[status] || 0) + count;
      if (retry_at) { retryAt = retryAt ? Math.min(retryAt, retry_at) : retry_at; retrying += count; }
      if (status === 'held') held += count;
      attempts = Math.max(attempts, work.attempts || 0);
      if (!['completed', 'skipped'].includes(status)) error ||= work.error;
    }
    if (type === 'media') {
      const waiting = Math.max(0, (context.target || 0) - progress.target);
      progress.target += waiting;
      progress[context.preparing ? 'pending' : 'failed'] += waiting;
    }
    progress.target += context.changed || 0;
    progress.failed += context.changed || 0;
    retryAt ||= context.preparing ? context.retryAt || 0 : 0;
    error ||= context.error || context.directoryError || (context.changed ? '部分目标分集已变更' : null);
    const details = { episodeStatuses, retrying, held };
    if (type !== 'media') {
      details.delivery = { pending: 0, completed: 0, failed: 0, skipped: 0 };
      for (const item of legacyMetadata.all(batch, series)) {
        if (!item.episode) { details.seriesMetadataStatus = item.status; continue; }
        const group = ['pending', 'retry', 'running'].includes(item.status) ? 'pending' : item.status;
        details.delivery[group] = (details.delivery[group] || 0) + item.count;
        if (item.error) details.deliveryError ||= item.error;
        if (item.retry_at) details.deliveryRetryAt = Math.min(details.deliveryRetryAt || Infinity, item.retry_at);
      }
    }
    if (type === 'media' && context.legacy) {
      details.delivery = { pending: 0, completed: 0, failed: 0, skipped: 0, unknown: 0 };
      for (const item of legacyMediaMetadata.all(...id, row.reused, batch, batch, series)) {
        const field = !item.status ? 'unknown' : ['completed','failed','skipped'].includes(item.status) ? item.status : 'pending';
        details.delivery[field] += item.count;
      }
    }
    const status = taskStatus(progress, retryAt, context.preparing, context.control, error);
    write.run(status, JSON.stringify(progress), Math.max(attempts, context.attempts || 0), retryAt, error,
      Date.now(), JSON.stringify(details), ...id);
  }

  function ensure(id, context) {
    add.run(...id);
    if (context) {
      const previous = JSON.parse(parent.get(...id).context);
      setContext.run(JSON.stringify({ ...previous, ...context }), ...id);
    }
  }

  function put(id, episode, index, result = {}, mediaTask = null) {
    ensure(id);
    const goal = target(id, episode);
    const row = parent.get(...id);
    const reused = JSON.parse(row.reused);
    if (Object.hasOwn(reused, episode)) {
      delete reused[episode];
      setReuse.run(JSON.stringify(reused), ...id);
    }
    const added = addWork.run(...goal, index ?? null, mediaTask).changes;
    if (result.status) updateWork.run(result.status, result.attempts || 0, result.retryAt || 0, result.error || null, mediaTask, index ?? null, ...goal);
    return !!added;
  }

  function reuse(id, episode, { clearWork = false, delivery } = {}) {
    ensure(id);
    const goal = target(id, episode);
    if (child.get(...goal)) {
      if (!clearWork) return false;
      dropWork.run(...goal);
    }
    const reused = JSON.parse(parent.get(...id).reused);
    if (Object.hasOwn(reused, episode) && reused[episode] === (delivery ?? true)) return false;
    setReuse.run(JSON.stringify({ ...reused, [episode]: delivery ?? true }), ...id);
    return true;
  }

  function publicRow(row) {
    return { batchId: row.batch_id, source: row.source, seriesId: row.series_id, taskType: row.data_type, status: row.status,
      ...emptyProgress(), ...JSON.parse(row.progress), attempts: row.attempts, updatedAt: row.updated_at,
      ...(row.retry_at && { retryAt: row.retry_at }), ...(row.error && { error: row.error }) };
  }

  function summaries(batch) {
    const programs = new Map();
    for (const row of batchTasks.all(batch)) {
      if (!programs.has(row.series_id)) programs.set(row.series_id, {});
      programs.get(row.series_id)[row.data_type] = { ...publicRow(row), ...JSON.parse(row.details) };
    }
    return programs;
  }

  function aggregate(batch, programs, job) {
    const grouped = [...programs.values()];
    return Object.fromEntries(TYPES.map(type => {
      const rows = grouped.flatMap(tasks => tasks[type] ? [tasks[type]] : []);
      const progress = emptyProgress();
      for (const row of rows) for (const field of Object.keys(progress)) progress[field] += row[field];
      const error = rows.find(row => row.error)?.error;
      const retryAt = Math.min(Infinity, ...rows.flatMap(row => row.retryAt ? [row.retryAt] : []));
      const selected = job.origin?.type === 'outputs' ? job.origin.seriesIds?.some(series => outputTaskTypes(job.origin, series).includes(type))
        ?? job.origin.outputs.includes(type === 'media' ? 'media' : 'metadata')
        : type !== 'media' || job.origin?.kind !== 'automatic';
      const preparing = selected && (active(rows.find(row => active(row.status))?.status) || !rows.length && ['catalog','submit'].includes(job.phase));
      const status = !rows.length && !preparing || rows.length && rows.every(row => row.status === 'skipped') ? 'skipped'
        : taskStatus(progress, retryAt < Infinity ? retryAt : 0, preparing,
          job.cancelledAt ? 'cancelled' : job.paused ? 'paused' : null, rows.some(row => ['failed','partial'].includes(row.status)));
      return [type, { batchId: batch, taskType: type, status, ...progress, attempts: Math.max(0, ...rows.map(row => row.attempts)),
        ...(retryAt < Infinity && { retryAt }), ...(error && { error }) }];
    }));
  }
  return { key, target, ensure, refresh, put, reuse, summaries, aggregate,
    reused: id => JSON.parse(parent.get(...id)?.reused || '{}'), child: (...goal) => child.get(...goal), rows: id => batchTasks.all(id) };
}

module.exports = { createCollectionState, TYPES, typeFor, activeWork, partForType, outputsForTypes, outputTaskTypes };
