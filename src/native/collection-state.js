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

function taskStatus(counts, retryAt, preparing, held, error, started) {
  if (held) return held;
  if (counts.running) return 'running';
  if (counts.pending || preparing) {
    if (retryAt) return 'retry';
    // Between two work items there may be no active executor.
    const progressed = counts.completed || counts.failed || counts.partial || counts.skipped;
    return started || progressed ? 'running' : 'pending';
  }
  if (counts.failed || counts.partial || error) return counts.completed ? 'partial' : 'failed';
  if (!counts.completed) return 'skipped';
  return counts.completed === counts.target ? 'completed' : 'partial';
}

function collectionError(result) {
  if (!['retry', 'partial', 'failed', 'stopped', 'cancelled'].includes(result.status)) return null;
  if (result.status === 'partial' && result.retryAt && !result.error && !result.errorCode) return null;
  switch (result.errorCode) {
    case 'UPSTREAM_RATE_LIMITED': case 'HTTP_429': return 'UPSTREAM_RATE_LIMITED';
    case 'UPSTREAM_INCOMPLETE_METADATA': case 'VIDEO_DETAIL_EPISODE_MISMATCH':
    case 'PUBLIC_DETAILS_INVALID': case 'INVALID_RESPONSE': return 'UPSTREAM_INVALID_DATA';
    case 'PUBLIC_DETAILS_TIMEOUT': case 'ETIMEDOUT': case 'ECONNABORTED': return 'UPSTREAM_TIMEOUT';
    case 'VIDEO_DETAIL_REQUEST_FAILED': case 'PUBLIC_DETAILS_HTTP': case 'PUBLIC_DETAILS_NETWORK':
    case 'ECONNRESET': case 'ENOTFOUND': case 'UPSTREAM_REQUEST_FAILED': return 'UPSTREAM_REQUEST_FAILED';
    case 'SOURCE_UNAVAILABLE': case 'SOURCE_UNSUPPORTED': case 'EPISODE_NOT_FOUND': return 'SOURCE_UNAVAILABLE';
    case 'EEXIST': case 'FILE_CONFLICT': return 'FILE_CONFLICT';
    case 'ENOSPC': case 'EACCES': case 'EIO': return 'STORAGE_ERROR';
    case 'ARTIFACT_INVALID': return 'ARTIFACT_INVALID';
    default: return result.status === 'partial' ? 'INCOMPLETE_CAPTURE' : 'COLLECTION_FAILED';
  }
}

function createCollectionState(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS series_tasks (
    batch_id TEXT NOT NULL, source TEXT NOT NULL, series_id TEXT NOT NULL,
    data_type TEXT NOT NULL CHECK (data_type IN ('media','metadata','comments','danmaku')),
    status TEXT NOT NULL DEFAULT 'pending', progress TEXT NOT NULL DEFAULT '{}',
    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, error TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0, reused TEXT NOT NULL DEFAULT '{}',
    context TEXT NOT NULL DEFAULT '{}',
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
  if (!db.prepare('PRAGMA table_info(series_tasks)').all().some(column => column.name === 'operation')) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE series_tasks ADD COLUMN operation TEXT NOT NULL DEFAULT 'download' CHECK (operation IN ('download','update'));
      UPDATE series_tasks SET operation='update' WHERE batch_id IN
        (SELECT id FROM download_batches WHERE json_extract(payload,'$.origin.resumeBatch') IS NOT NULL
           OR json_extract(payload,'$.operation')='update');
      COMMIT;`);
  }
  if (!db.prepare('PRAGMA table_info(collection_work_items)').all().some(column => column.name === 'refresh')) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE collection_work_items ADD COLUMN refresh INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE collection_work_items ADD COLUMN published_identity TEXT;
      UPDATE collection_work_items AS work SET refresh=1
       WHERE data_type!='media' AND EXISTS (SELECT 1 FROM output_metadata
        WHERE batch=work.batch_id AND series=work.series_id AND episode=work.episode_id AND json_extract(payload,'$.refresh'));
      COMMIT;`);
  }
  if (!db.prepare('PRAGMA table_info(collection_work_items)').all().some(column => column.name === 'error_code'))
    db.exec('ALTER TABLE collection_work_items ADD COLUMN error_code TEXT');
  const parentWhere = 'batch_id=? AND source=? AND series_id=? AND data_type=?';
  const childWhere = parentWhere + ' AND target_scope=? AND episode_id=?';
  const add = db.prepare('INSERT OR IGNORE INTO series_tasks(batch_id,source,series_id,data_type) VALUES (?,?,?,?)');
  const parent = db.prepare(`SELECT * FROM series_tasks WHERE ${parentWhere}`);
  const group = db.prepare(`SELECT target_scope,status,error_code,COUNT(*) AS count,MAX(attempts) AS attempts,
    MIN(NULLIF(retry_at,0)) AS retry_at,MIN(error) AS error FROM collection_work_items WHERE ${parentWhere}
    GROUP BY target_scope,status,error_code,retry_at>0`);
  const write = db.prepare(`UPDATE series_tasks SET status=?,progress=?,attempts=?,retry_at=?,error=?,updated_at=? WHERE ${parentWhere}`);
  const setContext = db.prepare(`UPDATE series_tasks SET context=?,operation=? WHERE ${parentWhere}`);
  const setReuse = db.prepare(`UPDATE series_tasks SET reused=? WHERE ${parentWhere}`);
  if (!db.prepare('PRAGMA table_info(collection_work_items)').all().some(column => column.name === 'execution_id')) {
    db.exec(`BEGIN IMMEDIATE;
      ALTER TABLE collection_work_items ADD COLUMN execution_id TEXT;
      UPDATE collection_work_items SET execution_id=media_task_id WHERE media_task_id IS NOT NULL;
      COMMIT;`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS collection_execution ON collection_work_items(execution_id) WHERE execution_id IS NOT NULL');
  const child = db.prepare(`SELECT * FROM collection_work_items WHERE ${childWhere}`);
  const addWork = db.prepare(`INSERT OR IGNORE INTO collection_work_items
    (batch_id,source,series_id,data_type,target_scope,episode_id,episode_index,media_task_id) VALUES (?,?,?,?,?,?,?,?)`);
  const updateWork = db.prepare(`UPDATE collection_work_items SET status=?,attempts=?,retry_at=?,error=?,error_code=?,
    media_task_id=COALESCE(?,media_task_id),execution_id=COALESCE(?,execution_id),episode_index=COALESCE(?,episode_index),
    refresh=COALESCE(?,refresh),published_identity=COALESCE(?,published_identity) WHERE ${childWhere}`);
  const dropWork = db.prepare(`DELETE FROM collection_work_items WHERE ${childWhere}`);
  const batchTasks = db.prepare('SELECT * FROM series_tasks WHERE batch_id=? ORDER BY series_id, data_type');
  const sourceFor = (series, source) => source || selectionSource(series) || 'hongguo';
  const key = (batch, source, series, type) => [batch, sourceFor(series, source), series, type];
  const target = (id, episode) => [...id, episode ? 'episode' : 'series', episode];

  function refresh(id) {
    const row = parent.get(...id);
    if (!row) return;
    const type = id[3];
    const context = JSON.parse(row.context);
    const reuse = Object.keys(JSON.parse(row.reused));
    const progress = emptyProgress();
    progress.target = progress.completed = reuse.length;
    const errors = new Map();
    function addError(code, count, at) {
      const entry = errors.get(code) || { code, count: 0, retryAt: null };
      entry.count += count;
      if (at && (!entry.retryAt || at < entry.retryAt)) entry.retryAt = at;
      errors.set(code, entry);
    }
    let retryAt = 0, attempts = 0, error;
    for (const work of group.all(...id)) {
      const { status, count, retry_at } = work;
      const field = status === 'held' || status === 'retry' || retry_at && ['failed', 'stopped', 'partial'].includes(status) ? 'pending'
        : status === 'downloading' ? 'running' : ['stopped', 'cancelled'].includes(status) ? 'failed' : status;
      if (work.error_code) addError(work.error_code, count, retry_at);
      progress.target += count;
      progress[field] += count;
      if (retry_at) retryAt = retryAt ? Math.min(retryAt, retry_at) : retry_at;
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
    const status = taskStatus(progress, retryAt, context.preparing, context.control, error,
      row.status === 'running' || row.status === 'retry');
    if (context.changed) addError('TARGET_CHANGED', context.changed);
    if (context.error || context.preparing && context.directoryError)
      addError(context.error ? 'DIRECTORY_FAILED' : context.directoryCode || 'DIRECTORY_FAILED', 1,
        context.error ? null : context.retryAt);
    if (errors.size) progress.errors = [...errors.values()].sort((a, b) => a.code.localeCompare(b.code));
    const serialized = JSON.stringify(progress);
    attempts = Math.max(attempts, context.attempts || 0);
    if (status !== row.status || serialized !== row.progress || attempts !== row.attempts ||
        retryAt !== row.retry_at || error !== row.error)
      write.run(status, serialized, attempts, retryAt, error, Date.now(), ...id);

  }

  function ensure(id, context) {
    add.run(...id);
    if (context) {
      const row = parent.get(...id);
      setContext.run(JSON.stringify({ ...JSON.parse(row.context), ...context }), context.operation || row.operation, ...id);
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
    if (result.status) updateWork.run(result.status, result.attempts || 0, result.retryAt || 0, result.error || null,
      collectionError(result), mediaTask, mediaTask, index ?? null, result.refresh == null ? null : Number(result.refresh),
      result.publishedIdentity ?? null, ...goal);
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
    return { batchId: row.batch_id, source: row.source, seriesId: row.series_id, taskType: row.data_type, operation: row.operation, status: row.status,
      ...emptyProgress(), ...JSON.parse(row.progress), attempts: row.attempts, updatedAt: row.updated_at,
      ...(row.retry_at && { retryAt: row.retry_at }), ...(row.error && { error: row.error }) };
  }

  const pageTasks = db.prepare(`SELECT t.* FROM (
    SELECT batch,series FROM download_batch_items WHERE batch=? ORDER BY sequence LIMIT ? OFFSET ?
  ) AS page JOIN series_tasks t ON t.batch_id=page.batch AND t.series_id=page.series
    ORDER BY t.series_id,t.data_type`);

  function summaries(batch, page) {
    const programs = new Map();
    const rows = page ? pageTasks.all(batch, page.limit, page.offset) : batchTasks.all(batch);
    for (const row of rows) {
      if (!programs.has(row.series_id)) programs.set(row.series_id, {});
      programs.get(row.series_id)[row.data_type] = publicRow(row);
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
          job.cancelledAt ? 'cancelled' : job.paused ? 'paused' : null, rows.some(row => ['failed','partial'].includes(row.status)),
          rows.some(row => row.status === 'running'));
      return [type, { batchId: batch, taskType: type, status, ...progress, attempts: Math.max(0, ...rows.map(row => row.attempts)),
        ...(retryAt < Infinity && { retryAt }), ...(error && { error }) }];
    }));
  }
  return { key, target, ensure, refresh, put, reuse, summaries, aggregate,
    reused: id => JSON.parse(parent.get(...id)?.reused || '{}'), child: (...goal) => child.get(...goal), rows: id => batchTasks.all(id) };
}

module.exports = { createCollectionState, collectionError, TYPES, typeFor, activeWork, partForType, outputsForTypes, outputTaskTypes };
