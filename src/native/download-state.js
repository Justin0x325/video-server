const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DOWNLOAD_STATE_FILE = 'download-state.sqlite';
const METADATA_PARTS = ['base', 'comments', 'danmaku'];
const BATCH_TASK_TYPES = ['media', 'metadata', 'comments', 'danmaku'];
const taskTypesSql = BATCH_TASK_TYPES.map(type => "('" + type + "')").join(',');
const activeWork = "status IN ('pending','running','retry') OR (status='partial' AND retry_at>0)";
const artifactKind = part => part === 'base' ? 'metadata' : part;

function metadataParts(row) {
  if (row.parts) return JSON.parse(row.parts);
  if (!row.episode) return null;
  const payload = JSON.parse(row.payload);
  return Object.fromEntries(['base', ...(payload.parts || METADATA_PARTS).filter(part => part !== 'base')]
    .map(part => [part, { status: ['completed', 'failed'].includes(row.status) ? row.status : 'pending' }]));
}

const PENDING_METADATA = `json_extract(payload, '$.status') = 'completed'
  AND json_extract(payload, '$.metadata.status') IN ('pending', 'retry')`;

function completedMetadata(task) {
  return task.status === 'completed' && ['completed', 'skipped', 'failed'].includes(task.metadata?.status)
    ? JSON.stringify(task.metadata) : null;
}

function openDownloadState(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS initialized (id INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS upstream_cooldowns (
        scope TEXT PRIMARY KEY, until INTEGER NOT NULL, attempts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS download_tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS download_tasks_explicit_pending_metadata ON download_tasks (id) WHERE ${PENDING_METADATA};
      DROP INDEX IF EXISTS download_tasks_pending_metadata;
      CREATE TABLE IF NOT EXISTS download_series (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS download_batches (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS download_batch_items (
        batch TEXT NOT NULL, series TEXT NOT NULL, sequence INTEGER NOT NULL,
        item TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', detail TEXT,
        offset INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY (batch, series)
      );
      CREATE INDEX IF NOT EXISTS download_batch_next ON download_batch_items (batch, status, sequence);
      CREATE INDEX IF NOT EXISTS download_batch_order ON download_batch_items (batch, sequence);
      CREATE TABLE IF NOT EXISTS download_batch_tasks (
        batch TEXT NOT NULL, task TEXT NOT NULL, PRIMARY KEY (batch, task)
      );
      CREATE INDEX IF NOT EXISTS download_batch_task_owners ON download_batch_tasks (task, batch);
      CREATE TABLE IF NOT EXISTS download_batch_task_completions (
        batch TEXT NOT NULL, task TEXT NOT NULL, metadata TEXT, PRIMARY KEY (batch, task)
      );
      CREATE TABLE IF NOT EXISTS download_task_consumers (
        task TEXT NOT NULL, attempt TEXT NOT NULL, batch TEXT NOT NULL, PRIMARY KEY (task, attempt, batch)
      );
      CREATE TABLE IF NOT EXISTS download_batch_admissions (
        batch TEXT NOT NULL, run TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL,
        PRIMARY KEY (batch, run, task)
      );
      CREATE INDEX IF NOT EXISTS download_batch_admission_task ON download_batch_admissions (task, kind, batch, run);
      CREATE TABLE IF NOT EXISTS artifacts (
        source TEXT NOT NULL, series_id TEXT NOT NULL, episode_id TEXT NOT NULL,
        kind TEXT NOT NULL, episode_index INTEGER, relative_path TEXT NOT NULL,
        size INTEGER NOT NULL, identity TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ready',
        PRIMARY KEY (source, series_id, episode_id, kind)
      );
      CREATE TABLE IF NOT EXISTS output_plans (
        batch TEXT NOT NULL, series TEXT NOT NULL, directory TEXT NOT NULL,
        PRIMARY KEY (batch, series)
      );
      CREATE TABLE IF NOT EXISTS output_metadata (
        batch TEXT NOT NULL, series TEXT NOT NULL, episode TEXT NOT NULL,
        payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
        PRIMARY KEY (batch, series, episode)
      );
      CREATE TABLE IF NOT EXISTS batch_tasks (
        batch_id TEXT NOT NULL, task_type TEXT NOT NULL CHECK (task_type IN ('media','metadata','comments','danmaku')),
        status TEXT NOT NULL DEFAULT 'pending', progress TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, error TEXT,
        PRIMARY KEY (batch_id, task_type)
      );
      CREATE TABLE IF NOT EXISTS output_metadata_work (
        batch TEXT NOT NULL, series TEXT NOT NULL, episode TEXT NOT NULL,
        part TEXT NOT NULL CHECK (part IN ('base','comments','danmaku')),
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, error TEXT,
        PRIMARY KEY (batch, series, episode, part)
      );
      CREATE INDEX IF NOT EXISTS output_work_due ON output_metadata_work(part, retry_at) WHERE ${activeWork};
      CREATE INDEX IF NOT EXISTS output_work_artifact ON output_metadata_work(series, episode, part);
      CREATE TABLE IF NOT EXISTS output_previews (
        preview TEXT NOT NULL, series TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (preview, series)
      );
      CREATE TABLE IF NOT EXISTS output_checkpoints (
        batch TEXT NOT NULL, series TEXT NOT NULL, episode TEXT NOT NULL, part TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (batch, series, episode, part)
      );
      CREATE INDEX IF NOT EXISTS output_metadata_due ON output_metadata(status, retry_at);
      CREATE INDEX IF NOT EXISTS output_metadata_artifact ON output_metadata(series, episode, status);
      CREATE TABLE IF NOT EXISTS download_batch_catalog (
        batch TEXT NOT NULL, series TEXT NOT NULL, episodes TEXT NOT NULL,
        PRIMARY KEY (batch, series)
      );
      CREATE TABLE IF NOT EXISTS download_batch_check_items (
        batch TEXT NOT NULL, series TEXT NOT NULL, episodes TEXT NOT NULL, PRIMARY KEY (batch, series)
      );
    `);
    if (!db.prepare('PRAGMA table_info(output_metadata)').all().some(column => column.name === 'parts'))
      db.exec('ALTER TABLE output_metadata ADD COLUMN parts TEXT');
    if (!db.prepare('PRAGMA table_info(artifacts)').all().some(column => column.name === 'representation'))
      db.exec("ALTER TABLE artifacts ADD COLUMN representation TEXT NOT NULL DEFAULT 'legacy'");
    if (!db.prepare('PRAGMA table_info(download_batch_items)').all().some(column => column.name === 'confirmed')) {
      db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE download_batch_items ADD COLUMN confirmed TEXT;
        UPDATE download_batch_items AS item SET confirmed = (
          SELECT json_object('id', json_extract(batch.payload, '$.preview.id'), 'episodes', json(candidate.episodes))
          FROM download_batch_check_items AS candidate JOIN download_batches AS batch ON batch.id=candidate.batch
          WHERE candidate.batch=item.batch AND candidate.series=item.series
            AND json_extract(batch.payload, '$.preview.status') IN ('applying', 'applied')
        ) WHERE item.status IN ('pending', 'failed');
        COMMIT;`);
    }
    if (!db.prepare('PRAGMA table_info(download_batch_task_completions)').all().some(column => column.name === 'metadata')) {
      db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE download_batch_task_completions ADD COLUMN metadata TEXT;
        UPDATE download_batch_task_completions AS delivery SET metadata = json_extract(task.payload, '$.metadata')
          FROM download_tasks AS task WHERE delivery.task = task.id
          AND json_extract(task.payload, '$.status') = 'completed'
          AND json_extract(task.payload, '$.metadata.status') IN ('completed', 'skipped');
        COMMIT;`);
    }
    if (!db.prepare('SELECT 1 FROM initialized WHERE id=2').get()) {
      db.exec(`BEGIN IMMEDIATE;
        UPDATE download_batch_task_completions AS delivery SET metadata = json_extract(task.payload, '$.metadata')
          FROM download_tasks AS task WHERE delivery.task = task.id AND delivery.metadata IS NULL
          AND json_extract(task.payload, '$.status') = 'completed'
          AND json_extract(task.payload, '$.metadata.status') = 'failed';
        INSERT INTO initialized VALUES (2);
        COMMIT;`);
    }
    if (!db.prepare('SELECT 1 FROM initialized WHERE id=4').get()) {
      db.exec(`BEGIN IMMEDIATE;
        INSERT OR IGNORE INTO batch_tasks(batch_id,task_type)
          SELECT id,column1 FROM download_batches CROSS JOIN (VALUES ${taskTypesSql});
        INSERT OR IGNORE INTO output_metadata_work(batch,series,episode,part,status,attempts,retry_at,error)
          SELECT row.batch,row.series,row.episode,w.key,
            CASE json_extract(w.value,'$.status') WHEN 'running' THEN 'pending'
              ELSE COALESCE(json_extract(w.value,'$.status'),'pending') END,
            COALESCE(json_extract(w.value,'$.attempts'),0), COALESCE(json_extract(w.value,'$.retryAt'),0), json_extract(w.value,'$.error')
          FROM output_metadata AS row, json_each(row.parts) AS w
          WHERE w.key IN ('base','comments','danmaku');
        INSERT OR IGNORE INTO output_metadata_work(batch,series,episode,part,status,attempts,retry_at,error)
          SELECT row.batch,row.series,row.episode,part.column1,row.status,row.attempts,row.retry_at,row.error
          FROM output_metadata AS row CROSS JOIN (VALUES ('base'),('comments'),('danmaku')) AS part
          WHERE row.parts IS NULL AND (part.column1='base' OR row.episode!='' AND
            (json_extract(row.payload,'$.parts') IS NULL OR part.column1 IN (SELECT value FROM json_each(row.payload,'$.parts'))));
        INSERT INTO initialized VALUES (4);
        COMMIT;`);
    }
    db.exec("UPDATE output_metadata_work SET status='pending' WHERE status='running'");
  } catch (error) {
    db.close();
    throw error;
  }
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
  function records(table, key, prepend = false, { beforeWrite, afterWrite } = {}) {
    const columns = prepend ? 'rowid, id, payload' : 'id, payload';
    const values = prepend ? `(SELECT COALESCE(MIN(rowid), 1) - 1 FROM ${table}), ?, ?` : '?, ?';
    const upsert = db.prepare(`INSERT INTO ${table} (${columns}) VALUES (${values}) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`);
    const insert = db.prepare(`INSERT INTO ${table} (id, payload) VALUES (?, ?)`);
    const erase = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    function write(statement, rows) {
      for (const row of rows) {
        const id = row?.[key];
        if (id == null || String(id).length === 0) throw new Error('下载记录缺少唯一编号');
        beforeWrite?.(row);
        statement.run(String(id), JSON.stringify(row));
        afterWrite?.(row);
      }
    }
    return {
      read: () => db.prepare(`SELECT payload FROM ${table} ORDER BY rowid`).all().map(row => JSON.parse(row.payload)),
      insert: rows => write(insert, rows),
      replace(rows) { transaction(() => { db.exec(`DELETE FROM ${table}`); write(insert, rows); }); },
      update(rows, removed = [], artifacts = []) {
        transaction(() => {
          for (const id of removed) erase.run(id);
          write(upsert, rows);
          for (const artifact of artifacts) saveArtifact(artifact);
        });
      },
    };
  }
  const putArtifact = db.prepare(`INSERT INTO artifacts
    (source, series_id, episode_id, kind, episode_index, relative_path, size, identity, status, representation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)
    ON CONFLICT (source, series_id, episode_id, kind) DO UPDATE SET
      episode_index=excluded.episode_index, relative_path=excluded.relative_path, size=excluded.size,
      identity=excluded.identity, status='ready', representation=excluded.representation WHERE artifacts.status != 'deleting'`);
  function saveArtifact(row) {
    if (!putArtifact.run(row.source, row.seriesId, row.episodeId, row.kind, row.index, row.relativePath,
      row.size, JSON.stringify(row.identity), row.representation || 'legacy').changes) throw new Error('该成品正在删除');
  }
  const readArtifact = db.prepare(`SELECT * FROM artifacts WHERE source=? AND series_id=? AND episode_id=? AND kind=?`);
  const writeOutputPlan = db.prepare('INSERT OR IGNORE INTO output_plans VALUES (?, ?, ?)');
  const writeMetadataWork = db.prepare(`INSERT OR IGNORE INTO output_metadata
    (batch,series,episode,payload) VALUES (?,?,?,?)`);
  const finishMetadataWork = db.prepare(`UPDATE output_metadata SET status=?, retry_at=?, attempts=?, error=?, parts=?
    WHERE batch=? AND series=? AND episode=?`);
  const readMetadata = db.prepare('SELECT * FROM output_metadata WHERE batch=? AND series=? AND episode=?');
  const readParts = db.prepare('SELECT * FROM output_metadata_work WHERE batch=? AND series=? AND episode=?');
  const putWork = db.prepare(`INSERT OR IGNORE INTO output_metadata_work(batch,series,episode,part) VALUES (?,?,?,?)`);
  const updateWork = db.prepare(`UPDATE output_metadata_work SET status=?, attempts=?, retry_at=?, error=?
    WHERE batch=? AND series=? AND episode=? AND part=?`);
  const readNextPart = db.prepare(`SELECT work.*, row.payload FROM output_metadata_work AS work
    JOIN output_metadata AS row USING (batch,series,episode)
    JOIN download_batches AS batch ON batch.id=work.batch
    WHERE work.part=? AND (${activeWork.replace(/status|retry_at/g, name => 'work.' + name)})
      AND NOT COALESCE(json_extract(batch.payload, '$.paused'), 0)
      AND json_extract(batch.payload, '$.cancelledAt') IS NULL
      AND NOT EXISTS (SELECT 1 FROM output_metadata_work AS prior
        WHERE prior.series=work.series AND prior.episode=work.episode AND prior.part=work.part AND prior.rowid<work.rowid
        AND (${activeWork.replace(/status|retry_at/g, name => 'prior.' + name)})
        AND NOT EXISTS (SELECT 1 FROM download_batches AS held WHERE held.id=prior.batch AND
          (json_extract(held.payload,'$.paused') OR json_extract(held.payload,'$.cancelledAt') IS NOT NULL)))
    ORDER BY work.retry_at, work.rowid LIMIT 1`);
  const refreshWork = db.prepare(`UPDATE output_metadata_work SET status='pending',attempts=0,retry_at=0,error=NULL
    WHERE batch=? AND series=? AND episode=? AND part=? AND retry_at=0 AND
      (status IN ('failed','partial','skipped') OR (? AND status='completed'))`);
  const checkpointCleanup = db.prepare(`DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=?
    AND (part=? OR part=? || ':partial')`);
  const createBatchTasks = db.prepare(`INSERT OR IGNORE INTO batch_tasks(batch_id,task_type)
    SELECT ?,column1 FROM (VALUES ${taskTypesSql})`);
  const dirtyTasks = new Set();
  const loadedTasks = new Set();
  let taskTimer;

  function markBatchTasks(id) {
    if (!id) return;
    dirtyTasks.add(id);
    if (!taskTimer) {
      taskTimer = setTimeout(() => {
        taskTimer = null;
        try { flushBatchTasks(); } catch (error) { console.warn('更新批次任务状态失败:', error?.code || 'SQLite'); }
      }, 250);
      taskTimer.unref?.();
    }
  }

  function storeWorkSummary(batch, series, episode) {
    const rows = readParts.all(batch, series, episode);
    const active = rows.filter(row => ['pending', 'running', 'retry'].includes(row.status) || row.status === 'partial' && row.retry_at);
    const retryAt = active.length ? Math.min(...active.map(row => row.retry_at)) : 0;
    const status = active.length ? retryAt ? 'retry' : 'pending'
      : rows.some(row => ['failed', 'partial'].includes(row.status)) ? 'failed'
        : rows.every(row => row.status === 'skipped') ? 'skipped' : 'completed';
    const error = rows.find(row => row.error)?.error || null;
    const parts = episode ? Object.fromEntries(rows.map(row => [row.part, { status: row.status, attempts: row.attempts,
      ...(row.retry_at && { retryAt: row.retry_at }), ...(row.error && { error: row.error }) }])) : null;
    finishMetadataWork.run(status, retryAt, Math.max(0, ...rows.map(row => row.attempts)), error,
      parts ? JSON.stringify(parts) : null, batch, series, episode);
    markBatchTasks(batch);
    return { status, retryAt, error, parts };
  }

  function insertWork(batch, series, work, { retry = false, audit = false } = {}) {
    const episode = work.episodeId;
    const inserted = writeMetadataWork.run(batch, series, episode, JSON.stringify(work)).changes;
    for (const part of episode ? work.parts || METADATA_PARTS : ['base']) {
      putWork.run(batch, series, episode, part);
      if (!inserted && (retry || audit)) refreshWork.run(batch, series, episode, part, Number(audit));
    }
    if (!inserted && (retry || audit) && work.legacyTaskId && readMetadata.get(batch, series, episode)
      && !readParts.all(batch, series, episode).some(row => row.status === 'running')) {
      const existing = JSON.parse(readMetadata.get(batch, series, episode).payload);
      if (existing.legacyTaskId && existing.legacyIdentity !== work.legacyIdentity)
        db.prepare('UPDATE output_metadata SET payload=? WHERE batch=? AND series=? AND episode=?')
          .run(JSON.stringify(work), batch, series, episode);
    }
    if (inserted || retry || audit) storeWorkSummary(batch, series, episode);
    return !!inserted;
  }

  const writeBatch = db.prepare('INSERT INTO download_batches VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
  function saveBatch(batch) {
    const result = writeBatch.run(batch.id, JSON.stringify(batch));
    createBatchTasks.run(batch.id);
    markBatchTasks(batch.id);
    return result;
  }
  const readBatch = db.prepare('SELECT payload FROM download_batches WHERE id=?');
  const readServiceBatchPage = db.prepare(`SELECT rowid AS cursor, payload FROM download_batches
    WHERE rowid < ? AND json_extract(payload, '$.origin.kind') = 'service' ORDER BY rowid DESC LIMIT ?`);
  const addItem = db.prepare(
    'INSERT OR IGNORE INTO download_batch_items (batch, series, sequence, item, status, detail) VALUES (?, ?, ?, ?, ?, ?)');
  const nextSequence = db.prepare('SELECT COALESCE(MAX(sequence), -1) + 1 AS value FROM download_batch_items WHERE batch=?');
  const updateItem = db.prepare('UPDATE download_batch_items SET status=?, offset=?, detail=?, error=? WHERE batch=? AND series=?');
  const findNextItem = db.prepare("SELECT * FROM download_batch_items WHERE batch=? AND status='pending' ORDER BY sequence LIMIT 1");
  const addMembership = db.prepare('INSERT OR IGNORE INTO download_batch_tasks VALUES (?, ?)');
  const taskMembership = db.prepare('SELECT task FROM download_batch_tasks WHERE batch=? ORDER BY rowid');
  const taskBatches = db.prepare('SELECT batch FROM download_batch_tasks WHERE task=?');
  const readTask = db.prepare('SELECT payload FROM download_tasks WHERE id=?');
  const readCompletedTask = db.prepare("SELECT payload FROM download_tasks WHERE id=? AND json_extract(payload, '$.status')='completed'");
  const addTaskCompletion = db.prepare(`INSERT INTO download_batch_task_completions (batch, task, metadata)
    SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM download_batches WHERE id=?)
    ON CONFLICT(batch, task) DO UPDATE SET metadata=excluded.metadata
      WHERE download_batch_task_completions.metadata IS NULL AND excluded.metadata IS NOT NULL`);
  const setLinkedMetadata = db.prepare(`UPDATE download_batch_task_completions SET metadata=?
    WHERE task=? AND metadata IS NULL AND batch IN (SELECT batch FROM download_batch_tasks WHERE task=?)`);
  const clearTaskMetadata = db.prepare('UPDATE download_batch_task_completions SET metadata=NULL WHERE batch=? AND task=?');
  const reopenFailedMetadata = db.prepare(`UPDATE download_batch_task_completions SET metadata=?
    WHERE batch=? AND task=? AND json_extract(metadata, '$.status') = 'failed'`);
  const completedTasks = db.prepare(`SELECT task FROM download_batch_task_completions WHERE batch=?
    UNION SELECT task FROM download_batch_admissions WHERE batch=? AND kind IN ('existing', 'downloaded', 'repaired')`);
  const readCompletedMetadata = db.prepare('SELECT task, metadata FROM download_batch_task_completions WHERE batch=? AND metadata IS NOT NULL');
  const addConsumer = db.prepare('INSERT OR IGNORE INTO download_task_consumers VALUES (?, ?, ?)');
  const readConsumers = db.prepare('SELECT batch FROM download_task_consumers WHERE task=? AND attempt=?');
  const clearOldConsumers = db.prepare('DELETE FROM download_task_consumers WHERE task=? AND attempt<>?');
  const legacyConsumers = db.prepare(`SELECT DISTINCT admission.batch FROM download_batch_admissions AS admission
    JOIN download_batches AS batch ON batch.id=admission.batch
    WHERE admission.task=? AND admission.kind='shared' AND json_extract(batch.payload, '$.run')=admission.run`);
  const addAdmission = db.prepare('INSERT OR IGNORE INTO download_batch_admissions VALUES (?, ?, ?, ?)');
  const finishAdmission = db.prepare(`
    UPDATE download_batch_admissions SET kind=CASE WHEN kind='repair' AND ?='downloaded' THEN 'repaired' ELSE ? END
    WHERE batch=? AND run=? AND task=? AND kind IN ('download', 'repair')
  `);
  const countAdmissions = db.prepare('SELECT kind, COUNT(*) AS count FROM download_batch_admissions WHERE batch=? AND run=? GROUP BY kind');
  const clearAdmissions = db.prepare('DELETE FROM download_batch_admissions WHERE batch=?');
  const eraseBatch = db.prepare('DELETE FROM download_batches WHERE id=?');
  const eraseItems = db.prepare('DELETE FROM download_batch_items WHERE batch=?');
  const eraseMembership = db.prepare('DELETE FROM download_batch_tasks WHERE batch=?');
  const eraseTaskCompletions = db.prepare('DELETE FROM download_batch_task_completions WHERE batch=?');
  const listItems = db.prepare('SELECT item, status, error FROM download_batch_items WHERE batch=? ORDER BY sequence LIMIT ? OFFSET ?');
  const countItemStatuses = db.prepare('SELECT status, COUNT(*) AS count FROM download_batch_items WHERE batch=? GROUP BY status');
  const findItem = db.prepare('SELECT 1 FROM download_batch_items WHERE batch=? AND series=?');
  const findConfirmedItem = db.prepare('SELECT confirmed FROM download_batch_items WHERE batch=? AND series=?');
  const listFailedItems = db.prepare("SELECT item, error FROM download_batch_items WHERE batch=? AND status='failed' ORDER BY sequence LIMIT ? OFFSET ?");
  const readCatalog = db.prepare('SELECT episodes FROM download_batch_catalog WHERE batch=? AND series=?');
  const writeCatalog = db.prepare('INSERT INTO download_batch_catalog VALUES (?, ?, ?) ON CONFLICT(batch, series) DO UPDATE SET episodes=excluded.episodes');
  const eraseCatalog = db.prepare('DELETE FROM download_batch_catalog WHERE batch=?');
  const eraseCheck = db.prepare('DELETE FROM download_batch_check_items WHERE batch=?');
  const saveCheck = db.prepare('INSERT INTO download_batch_check_items VALUES (?, ?, ?)');
  const resetCheckedItems = db.prepare(`UPDATE download_batch_items AS item SET status='pending', detail=NULL, offset=0, error=NULL,
    confirmed=(SELECT json_object('id', ?, 'episodes', json(episodes)) FROM download_batch_check_items
      WHERE batch=item.batch AND series=item.series)
    WHERE batch=? AND series IN (SELECT series FROM download_batch_check_items WHERE batch=?)`);
  function taskConsumers(task) {
    const rows = task.downloadAttempt ? readConsumers.all(task.id, task.downloadAttempt) : legacyConsumers.all(task.id);
    return [...new Set([task.desktopBatchId, ...rows.map(row => row.batch)].filter(Boolean))];
  }
  function rememberTaskCompletion(task) {
    const metadata = completedMetadata(task);
    for (const batch of taskConsumers(task)) addTaskCompletion.run(batch, task.id, metadata, batch);
    if (metadata) setLinkedMetadata.run(metadata, task.id, task.id);
  }
  const countParts = db.prepare(`SELECT part,status,COUNT(*) AS count,COUNT(NULLIF(episode,'')) AS episodes,
     MAX(attempts) AS attempts, MIN(NULLIF(retry_at,0)) AS retry_at, MIN(error) AS error
     FROM output_metadata_work WHERE batch=? GROUP BY part,status`);
  const sumPlans = db.prepare(`SELECT SUM(json_extract(directory,'$.mediaTotal')) AS count,
     SUM(json_extract(directory,'$.mediaChanged')) AS missing FROM output_plans WHERE batch=?`);
  const countBatchMedia = db.prepare(`WITH media AS (SELECT CASE WHEN done.task IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM download_task_consumers WHERE task=t.id AND batch=? AND attempt=json_extract(t.payload,'$.downloadAttempt'))
       THEN 'completed' ELSE json_extract(t.payload,'$.status') END AS status,
     CASE WHEN done.task IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM download_task_consumers WHERE task=t.id AND batch=? AND attempt=json_extract(t.payload,'$.downloadAttempt'))
       THEN 0 ELSE COALESCE(json_extract(t.payload,'$.retryAt'),0) END AS retry_at,
     json_extract(t.payload,'$.sourceRetries') AS attempts,json_extract(t.payload,'$.error') AS error
     FROM download_batch_tasks AS membership JOIN download_tasks AS t ON t.id=membership.task
     LEFT JOIN download_batch_task_completions AS done ON done.batch=membership.batch AND done.task=membership.task
     WHERE membership.batch=?)
     SELECT status,COUNT(*) AS count,COALESCE(MIN(NULLIF(retry_at,0)),0) AS retry_at,
       MAX(attempts) AS attempts,MIN(error) AS error FROM media GROUP BY status,retry_at>0`);
  const writeTaskSummary = db.prepare(`UPDATE batch_tasks SET status=?,progress=?,attempts=?,retry_at=?,error=?
    WHERE batch_id=? AND task_type=?`);

  function flushBatchTasks(only) {
    const ids = only ? [only] : [...dirtyTasks];
    for (const id of ids) {
      const packed = readBatch.get(id);
      if (packed) {
        const batch = JSON.parse(packed.payload);
        const origin = batch.origin || {};
        const selected = origin.type === 'outputs' ? origin.outputs : origin.kind === 'automatic' ? ['metadata'] : ['media','metadata'];
        const itemFailures = countItemStatuses.all(id).find(row => row.status === 'failed')?.count || 0;
        const parts = countParts.all(id);
        const media = selected.includes('media') ? countBatchMedia.all(id, id, id) : [];
        transaction(() => {
          for (const type of BATCH_TASK_TYPES) {
            const isMedia = type === 'media';
            const enabled = selected.includes(isMedia ? 'media' : 'metadata') && (!origin.selection || isMedia
              || Object.values(origin.selection).some(value => (type === 'metadata' && value.seriesMetadata) ||
                value.metadata?.some(item => (item.parts || METADATA_PARTS).includes(type === 'metadata' ? 'base' : type))));
            const work = isMedia ? media : parts.filter(row => artifactKind(row.part) === type);
            const progress = { target: 0, completed: 0, failed: 0, partial: 0, pending: 0, running: 0, skipped: 0 };
            let retryAt = 0, attempts = 0, error;
            for (const row of work) {
              const { status, retry_at, count = 1 } = row;
              const key = status === 'downloading' || status === 'running' ? 'running'
                : status === 'failed' || status === 'stopped' ? retry_at ? 'pending' : 'failed'
                  : status === 'retry' ? 'pending' : status === 'partial' && retry_at ? 'pending' : status;
              progress.target += count;
              if (Object.hasOwn(progress, key)) progress[key] += count;
              if (retry_at && (!retryAt || retry_at < retryAt)) retryAt = retry_at;
              attempts = Math.max(attempts, row.attempts || 0);
              if (row.error && !['completed','skipped'].includes(status)) error ||= row.error;
            }
            if (isMedia && enabled) {
              const planned = sumPlans.get(id);
              const missing = planned.missing || 0;
              const unlinked = Math.max(0, (planned.count || 0) - progress.target);
              progress.target += unlinked + missing;
              progress[batch.phase === 'settled' ? 'failed' : 'pending'] += unlinked;
              progress.failed += missing;
            }
            const preparing = enabled && (batch.phase === 'submit' || batch.phase === 'catalog');
            const status = !enabled ? 'skipped' : batch.cancelledAt ? 'cancelled' : batch.paused ? 'paused'
              : progress.running ? 'running' : progress.pending || preparing ? (retryAt || batch.retryAt ? 'retry' : 'pending')
                : progress.failed || progress.partial || itemFailures ? (progress.completed || progress.partial ? 'partial' : 'failed')
                  : progress.skipped === progress.target && progress.target ? 'skipped'
                    : !isMedia && parts.length && !progress.target ? 'skipped' : 'completed';
            writeTaskSummary.run(status, JSON.stringify(progress), Math.max(attempts, batch.seriesAttempts || 0),
              retryAt || (preparing ? batch.retryAt || 0 : 0), error || (enabled ? batch.error || batch.scan?.error || null : null), id, type);
          }
        });
        loadedTasks.add(id);
      }
      dirtyTasks.delete(id);
    }
  }

  const tasks = records('download_tasks', 'id', false, {
    beforeWrite(task) {
      if (task.status !== 'pending') return;
      const previous = readCompletedTask.get(task.id);
      if (previous) rememberTaskCompletion(JSON.parse(previous.payload));
    },
    afterWrite(task) {
      for (const id of new Set([...taskConsumers(task), ...taskBatches.all(task.id).map(row => row.batch)])) markBatchTasks(id);
      if (task.status === 'completed') rememberTaskCompletion(task);
      const { desktopBatchId: batch, desktopBatchRun: run, desktopBatchAdmission: kind, desktopBatchResult: result } = task;
      if (!batch || !run || !kind || !['pending', 'completed'].includes(task.status)) return;
      const row = readBatch.get(batch);
      const job = row && JSON.parse(row.payload);
      if (!job?.trackEpisodes || job.run !== run) return;
      if (task.downloadAttempt && task.status === 'pending') {
        clearOldConsumers.run(task.id, task.downloadAttempt);
        addConsumer.run(task.id, task.downloadAttempt, batch);
      }
      addAdmission.run(batch, run, task.id, kind);
      if (task.status === 'completed' && (result === 'existing' || result === 'downloaded'))
        finishAdmission.run(result, result, batch, run, task.id);
    },
  });
  const series = records('download_series', 'series_id', true);
  function saveItem(id, { item, offset, detail, status, error }) {
    updateItem.run(status, offset, detail ? JSON.stringify(detail) : null, error || null, id, item.seriesId);
    markBatchTasks(id);
  }
  function linkTasks(id, taskIds) {
    for (const task of taskIds) addMembership.run(id, task);
  }
  function append(batch, entries, start) {
    let added = 0;
    for (const [index, entry] of entries.entries()) {
      const result = addItem.run(batch.id, entry.item.seriesId, start + index, JSON.stringify(entry.item), 'pending',
        entry.detail ? JSON.stringify(entry.detail) : null);
      if (batch.update && result.changes) {
        added++;
        writeCatalog.run(batch.id, entry.item.seriesId, '[]');
      }
    }
    return added;
  }
  const setCooldown = db.prepare(`INSERT INTO upstream_cooldowns (scope, until, attempts) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET until=excluded.until, attempts=excluded.attempts`);
  const listCooldowns = db.prepare('SELECT scope, until, attempts FROM upstream_cooldowns');
  const clearCooldown = db.prepare('DELETE FROM upstream_cooldowns WHERE scope=?');
  return {
    needsArtifactImport() { return !db.prepare('SELECT 1 FROM initialized WHERE id=3').get(); },
    importArtifacts(artifacts, complete) {
      transaction(() => {
        if (!this.needsArtifactImport()) return;
        for (const row of artifacts) {
          if (!readArtifact.get(row.source, row.seriesId, row.episodeId, row.kind)) saveArtifact(row);
        }
        if (complete) db.prepare('INSERT INTO initialized VALUES (3)').run();
      });
    },
    getArtifact(source, seriesId, episodeId, kind) { return readArtifact.get(source, seriesId, episodeId, kind); },
    markArtifactDeleting(source, seriesId, episodeId, kind) {
      return db.prepare(`UPDATE artifacts SET status='deleting' WHERE source=? AND series_id=? AND episode_id=? AND kind=?
        AND status IN ('ready','deleting') RETURNING *`).get(source, seriesId, episodeId, kind);
    },
    finishArtifactDeletion(row) {
      db.prepare(`UPDATE artifacts SET status='deleted' WHERE source=? AND series_id=? AND episode_id=? AND kind=?
        AND status='deleting'`).run(row.source, row.series_id, row.episode_id, row.kind);
    },
    deletingArtifacts() { return db.prepare("SELECT * FROM artifacts WHERE status='deleting'").all(); },
    planOutputs(batch, series, directory, metadata) {
      transaction(() => {
        if (!writeOutputPlan.run(batch, series, JSON.stringify(directory)).changes) return;
        for (const work of metadata) insertWork(batch, series, work);
        markBatchTasks(batch);
      });
    },
    enqueueMetadata(batch, series, metadata, options) {
      return transaction(() => metadata.map(work => insertWork(batch, series, work, options)).some(Boolean));
    },
    metadataWorkForBatch(batch) { return db.prepare('SELECT * FROM output_metadata WHERE batch=?').all(batch); },
    getMetadataWork(batch, series, episode) { return readMetadata.get(batch, series, episode); },
    nextMetadataPart(part) { return readNextPart.get(part); },
    saveMetadataPart(row, result, artifacts = []) {
      return transaction(() => {
        const saved = updateWork.run(result.status, result.attempts || 0, result.retryAt || 0, result.error || null,
          row.batch, row.series, row.episode, row.part);
        if (!saved.changes) return null;
        for (const artifact of artifacts) saveArtifact(artifact);
        if (result.status === 'completed') checkpointCleanup.run(row.batch, row.series, row.episode, row.part, row.part);
        const summary = storeWorkSummary(row.batch, row.series, row.episode);
        if (summary.status === 'completed')
          db.prepare('DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=?').run(row.batch, row.series, row.episode);
        return summary;
      });
    },
    batchTasks(id) {
      if (!loadedTasks.has(id) || dirtyTasks.has(id)) flushBatchTasks(id);
      return Object.fromEntries(db.prepare('SELECT * FROM batch_tasks WHERE batch_id=?').all(id).map(row => [
        row.task_type, { batchId: row.batch_id, taskType: row.task_type, status: row.status, ...JSON.parse(row.progress),
          attempts: row.attempts, ...(row.retry_at && { retryAt: row.retry_at }), ...(row.error && { error: row.error }) },
      ]));
    },
    saveOutputPreview(preview, row) {
      db.prepare(`INSERT INTO output_previews VALUES (?,?,?) ON CONFLICT(preview,series)
        DO UPDATE SET payload=excluded.payload`).run(preview, row.seriesId, JSON.stringify(row));
    },
    outputPreviews(preview) {
      return db.prepare('SELECT payload FROM output_previews WHERE preview=? ORDER BY rowid').all(preview)
        .map(row => JSON.parse(row.payload));
    },
    hasPendingMetadataArtifact(series, episode) {
      return !!db.prepare("SELECT 1 FROM output_metadata WHERE series=? AND episode=? AND status IN ('pending','retry') LIMIT 1")
        .get(series, episode);
    },
    outputPlan(batch, series) {
      const row = db.prepare('SELECT directory FROM output_plans WHERE batch=? AND series=?').get(batch, series);
      return row ? JSON.parse(row.directory) : null;
    },
    metadataWork({ batch, series }) {
      return db.prepare('SELECT * FROM output_metadata WHERE batch=? AND series=? ORDER BY rowid').all(batch, series);
    },
    metadataCheckpoint(row, part, data) {
      if (data !== undefined) {
        if (!readMetadata.get(row.batch, row.series, row.episode)) return;
        db.prepare(`INSERT INTO output_checkpoints VALUES (?,?,?,?,?) ON CONFLICT(batch,series,episode,part)
          DO UPDATE SET payload=excluded.payload`).run(row.batch, row.series, row.episode, part, JSON.stringify(data));
        return;
      }
      const found = db.prepare('SELECT payload FROM output_checkpoints WHERE batch=? AND series=? AND episode=? AND part=?')
        .get(row.batch, row.series, row.episode, part);
      return found ? JSON.parse(found.payload) : null;
    },
    previousMetadataCheckpoint(row, part) {
      const input = JSON.parse(row.payload || '{}');
      if (!input.resumeBatch) return null;
      const found = db.prepare(`SELECT checkpoint.payload FROM output_checkpoints AS checkpoint
        JOIN output_metadata AS work USING (batch,series,episode)
        WHERE checkpoint.batch=? AND checkpoint.series=? AND checkpoint.episode=? AND checkpoint.part=?
          AND json_extract(work.payload,'$.source')=?`)
        .get(input.resumeBatch, row.series, row.episode, part, input.source);
      return found ? JSON.parse(found.payload) : null;
    },
    listUpstreamCooldowns() { return listCooldowns.all(); },
    saveUpstreamCooldown(scope, { until, attempts }) { setCooldown.run(scope, until, attempts); },
    clearUpstreamCooldown(scope) { clearCooldown.run(scope); },
    close() {
      clearTimeout(taskTimer);
      try { flushBatchTasks(); } finally { db.close(); }
    },
    initialize(legacy = {}) {
      transaction(() => {
        if (db.prepare('SELECT 1 FROM initialized WHERE id=1').get()) return;
        tasks.insert(legacy.tasks || []);
        series.insert(legacy.series || []);
        db.exec('INSERT INTO initialized VALUES (1)');
      });
    },
    tasks, series,
    pendingMetadataTaskIds() {
      return db.prepare(`SELECT id FROM download_tasks WHERE ${PENDING_METADATA}`).all().map(row => row.id);
    },
    createBatch(batch, entries) {
      transaction(() => { saveBatch(batch); append(batch, entries, 0); });
    },
    deleteBatch(id) {
      return transaction(() => {
        if (!eraseBatch.run(id).changes) return false;
        eraseItems.run(id);
        eraseMembership.run(id);
        eraseTaskCompletions.run(id);
        clearAdmissions.run(id);
        eraseCatalog.run(id);
        eraseCheck.run(id);
        for (const table of ['output_plans', 'output_metadata', 'output_checkpoints', 'output_metadata_work'])
          db.prepare(`DELETE FROM ${table} WHERE batch=?`).run(id);
        db.prepare('DELETE FROM batch_tasks WHERE batch_id=?').run(id);
        loadedTasks.delete(id);
        return true;
      });
    },
    saveBatch,
    saveBatches(batches) { transaction(() => { for (const batch of batches) saveBatch(batch); }); },
    appendBatchPage(batch, entries) {
      transaction(() => {
        const added = append(batch, entries, nextSequence.get(batch.id).value);
        saveBatch(batch.update ? { ...batch, update: { ...batch.update, newSeries: batch.update.newSeries + added } } : batch);
      });
    },
    getBatch(id) { const row = readBatch.get(id); return row ? JSON.parse(row.payload) : null; },
    listBatches() { return db.prepare('SELECT payload FROM download_batches ORDER BY rowid DESC').all().map(row => JSON.parse(row.payload)); },
    listServiceBatches({ before, limit }) {
      const rows = readServiceBatchPage.all(before ?? Number.MAX_SAFE_INTEGER, limit + 1);
      const nextBefore = rows.length > limit ? rows[limit - 1].cursor : null;
      return { batches: rows.slice(0, limit).map(row => JSON.parse(row.payload)), nextBefore };
    },
    listItems(id, limit, offset) { return listItems.all(id, limit, offset).map(row => JSON.parse(row.item)); },
    listBatchItems(id, limit, offset) {
      return listItems.all(id, limit, offset).map(row => ({ item: JSON.parse(row.item), status: row.status, error: row.error }));
    },
    hasItem(id, seriesId) { return !!findItem.get(id, seriesId); },
    beginCheck(batch) {
      transaction(() => { eraseCheck.run(batch.id); saveBatch(batch); });
    },
    commitCheck(batch, item, episodes) {
      transaction(() => {
        if (episodes.length) saveCheck.run(batch.id, item.seriesId, JSON.stringify(episodes));
        saveBatch(batch);
      });
    },
    knownEpisodes(id, seriesId) { return JSON.parse(readCatalog.get(id, seriesId)?.episodes || '[]'); },
    applyCheck(batch) {
      return transaction(() => {
        const reset = resetCheckedItems.run(batch.preview.id, batch.id, batch.id).changes;
        clearAdmissions.run(batch.id);
        saveBatch(batch);
        return reset;
      });
    },
    nextUnplannedItem(id) {
      const row = db.prepare("SELECT * FROM download_batch_items WHERE batch=? AND status='pending' AND detail IS NULL ORDER BY sequence LIMIT 1").get(id);
      return row && { item: JSON.parse(row.item), offset: row.offset, detail: null,
        confirmed: row.confirmed ? JSON.parse(row.confirmed) : null };
    },
    nextItem(id) {
      const row = findNextItem.get(id);
      return row && { item: JSON.parse(row.item), offset: row.offset, detail: row.detail ? JSON.parse(row.detail) : null,
        confirmed: row.confirmed ? JSON.parse(row.confirmed) : null };
    },
    confirmedItem(id, seriesId) {
      const row = findConfirmedItem.get(id, seriesId);
      return row?.confirmed ? JSON.parse(row.confirmed) : null;
    },
    saveItem,
    commitItem(id, entry, taskIds, count, admissions = [], episodeNumbers, skipped = [], artifacts = []) {
      transaction(() => {
        saveItem(id, entry);
        linkTasks(id, taskIds);
        for (const artifact of artifacts) saveArtifact(artifact);
        const current = readBatch.get(id);
        const batch = JSON.parse(current.payload);
        const confirmedUpdate = !!entry.confirmed?.id && entry.confirmed.id === batch.preview?.id;
        if (batch.trackEpisodes) {
          for (const { taskId, kind } of admissions) {
            addAdmission.run(id, batch.run, taskId, kind);
            if (confirmedUpdate) clearTaskMetadata.run(id, taskId);
            if (kind === 'existing' || kind === 'shared' || confirmedUpdate) {
              const record = readTask.get(taskId);
              const task = record && JSON.parse(record.payload);
              if (task?.downloadAttempt && (kind === 'shared'
                  || kind === 'existing' && ['pending', 'retry'].includes(task.metadata?.status)))
                addConsumer.run(taskId, task.downloadAttempt, id);
              if (kind === 'existing' || task?.status === 'completed')
                addTaskCompletion.run(id, taskId, task ? completedMetadata(task) : null, id);
            }
          }
        }
        if (skipped.length && confirmedUpdate) {
          batch.preview.skipped = (batch.preview.skipped || 0) + skipped.length;
          const examples = skipped.slice(0, 20).map(([vid, index]) => ({ seriesId: entry.item.seriesId, vid, index }));
          batch.preview.skippedEpisodes = [...(batch.preview.skippedEpisodes || []), ...examples].slice(0, 20);
        }
        if (episodeNumbers) {
          const previous = readCatalog.get(id, entry.item.seriesId);
          const known = new Set(previous ? JSON.parse(previous.episodes) : []);
          const previousCount = known.size;
          for (const number of episodeNumbers) known.add(number);
          writeCatalog.run(id, entry.item.seriesId, JSON.stringify([...known]));
          if (batch.update) {
            if (previous) batch.update.newEpisodes += known.size - previousCount;
            else batch.update.untrackedSeries++;
          }
        }
        saveBatch({ ...batch, retryAt: null, retrySeries: null, seriesAttempts: 0, error: null,
          admitted: (batch.admitted || 0) + count });
      });
    },
    resetItems(id, failedOnly, previewId) {
      const scope = previewId ? "AND json_extract(confirmed, '$.id')=?" : '';
      return db.prepare(`UPDATE download_batch_items SET status='pending', detail=NULL, offset=0, error=NULL${failedOnly ? '' : ', confirmed=NULL'}
        WHERE batch=? ${failedOnly ? "AND status='failed'" : ''} ${scope}`).run(id, ...(previewId ? [previewId] : [])).changes;
    },
    beginUpdate(batch, failedOnly, previewId) {
      return transaction(() => {
        const reset = this.resetItems(batch.id, failedOnly, previewId);
        if (previewId && !reset) return 0;
        if (!failedOnly) clearAdmissions.run(batch.id);
        saveBatch(batch);
        return reset;
      });
    },
    countItems(id) {
      const counts = { pending: 0, submitted: 0, failed: 0 };
      for (const { status, count } of countItemStatuses.all(id))
        counts[status] = count;
      return counts;
    },
    failedItems(id, limit, offset) {
      return listFailedItems.all(id, limit, offset).map(({ item, error }) => {
        const { seriesId, title } = JSON.parse(item);
        return { seriesId, title, error };
      });
    },
    episodeCounts(batch) {
      if (!batch.trackEpisodes) return { existing: null, shared: null, required: batch.admitted ?? null, downloaded: null, repaired: 0, repairPending: 0 };
      const counts = Object.fromEntries(countAdmissions.all(batch.id, batch.run).map(({ kind, count }) => [kind, count]));
      const repaired = counts.repaired || 0;
      const repairPending = counts.repair || 0;
      const downloaded = (counts.downloaded || 0) + repaired;
      return { existing: counts.existing || 0, shared: counts.shared || 0,
        required: (counts.download || 0) + repairPending + downloaded, downloaded, repaired, repairPending };
    },
    taskIds(id) { return taskMembership.all(id).map(row => row.task); },
    taskBatches(id) { return taskBatches.all(id).map(row => row.batch); },
    completedTaskIds(id) { return new Set(completedTasks.all(id, id).map(row => row.task)); },
    completedTaskMetadata(id) {
      return new Map(readCompletedMetadata.all(id).map(row => [row.task, JSON.parse(row.metadata)]));
    },
    retryTaskMetadata(id, taskId) {
      const row = readCompletedTask.get(taskId);
      if (!row) return false;
      const task = JSON.parse(row.payload);
      if (!['pending', 'retry', 'completed', 'skipped'].includes(task.metadata?.status)) return false;
      return Boolean(reopenFailedMetadata.run(completedMetadata(task), id, taskId).changes);
    },
    taskConsumers,
  };
}

function readDownloadSnapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const read = table => db.prepare(`SELECT payload FROM ${table} ORDER BY rowid`).all().map(row => JSON.parse(row.payload));
    return { tasks: read('download_tasks'), series: read('download_series') };
  } finally { db.close(); }
}

module.exports = { DOWNLOAD_STATE_FILE, openDownloadState, readDownloadSnapshot, METADATA_PARTS, metadataParts, artifactKind };
