const fs = require('node:fs');
const path = require('node:path');
const { createMetadataExecutions } = require('./metadata-executions');
const { createVideoQueue, VIDEO } = require('./video-queue');
const { DatabaseSync } = require('node:sqlite');
const { createCollectionState, TYPES: BATCH_TASK_TYPES, typeFor: artifactKind, activeWork, outputTaskTypes } = require('./collection-state');
const { currentArtifact } = require('./artifact-files');
const { upgradeConfirmedItems, legacyMetadataParts } = require('./download-state-upgrade');

const DOWNLOAD_STATE_FILE = 'download-state.sqlite';
const METADATA_PARTS = ['base', 'comments', 'danmaku'];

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
    `);
    if (!db.prepare('PRAGMA table_info(output_metadata)').all().some(column => column.name === 'parts'))
      db.exec('ALTER TABLE output_metadata ADD COLUMN parts TEXT');
    if (!db.prepare('PRAGMA table_info(artifacts)').all().some(column => column.name === 'collected_at'))
      db.exec('ALTER TABLE artifacts ADD COLUMN collected_at TEXT');
    upgradeConfirmedItems(db);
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
    if (!db.prepare('PRAGMA table_info(output_metadata)').all().some(column => column.name === 'reused_parts'))
      db.exec("ALTER TABLE output_metadata ADD COLUMN reused_parts TEXT NOT NULL DEFAULT '[]'");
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
  const collection = createCollectionState(db);
  const executions = createMetadataExecutions(db);

  function records(table, key, prepend = false, { beforeWrite, afterWrite } = {}) {
    const filter = table === 'download_tasks' ? ' WHERE ' + VIDEO : '';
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
      read: () => db.prepare(`SELECT payload FROM ${table}${filter} ORDER BY rowid`).all().map(row => JSON.parse(row.payload)),
      insert: rows => write(insert, rows),
      write: row => write(upsert, [row]),
      replace(rows) { transaction(() => { db.exec(`DELETE FROM ${table}${filter}`); write(insert, rows); }); },
      update(rows, removed = [], artifacts = []) {
        transaction(() => {
          for (const id of removed) erase.run(id);
          for (const artifact of artifacts) saveArtifact(artifact);
          write(upsert, rows);
        });
      },
    };
  }
  const putArtifact = db.prepare(`INSERT INTO artifacts
    (source, series_id, episode_id, kind, episode_index, relative_path, size, identity, status, collected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)
    ON CONFLICT (source, series_id, episode_id, kind) DO UPDATE SET
      episode_index=excluded.episode_index, relative_path=excluded.relative_path, size=excluded.size,
      identity=excluded.identity, status='ready',
      collected_at=COALESCE(excluded.collected_at, CASE WHEN artifacts.identity=excluded.identity
        AND artifacts.size=excluded.size THEN artifacts.collected_at END) WHERE artifacts.status != 'deleting'`);
  function saveArtifact(row) {
    if (!putArtifact.run(row.source, row.seriesId, row.episodeId, row.kind, row.index, row.relativePath,
      row.size, JSON.stringify(row.identity), row.collectedAt ?? null).changes) throw new Error('该成品正在删除');
  }
  const readArtifact = db.prepare(`SELECT * FROM artifacts WHERE source=? AND series_id=? AND episode_id=? AND kind=?`);
  db.exec('CREATE INDEX IF NOT EXISTS output_plan_series ON output_plans(series)');
  const readOutputPlan = db.prepare('SELECT directory FROM output_plans WHERE batch=? AND series=?');
  const writeOutputPlan = db.prepare('INSERT OR IGNORE INTO output_plans VALUES (?, ?, ?)');
  const writeMetadataWork = db.prepare(`INSERT OR IGNORE INTO output_metadata
    (batch,series,episode,payload) VALUES (?,?,?,?)`);
  const finishMetadataWork = db.prepare(`UPDATE output_metadata SET status=?, retry_at=?, attempts=?, error=?, parts=?
    WHERE batch=? AND series=? AND episode=?`);
  const readMetadata = db.prepare('SELECT * FROM output_metadata WHERE batch=? AND series=? AND episode=?');
  const partName = "CASE work.data_type WHEN 'metadata' THEN 'base' ELSE work.data_type END";
  const readParts = db.prepare(`SELECT work.*, ${partName} AS part FROM collection_work_items AS work
    WHERE batch_id=? AND series_id=? AND episode_id=? AND data_type!='media'`);
  const readNextPart = db.prepare(`SELECT work.*, work.batch_id AS batch, work.series_id AS series,
    work.episode_id AS episode, ${partName} AS part, row.payload,
    json_extract(task.payload,'$.revision') AS revision, json_extract(task.payload,'$.owner') AS owner,
    json_extract(task.payload,'$.refresh') AS force_refresh FROM collection_work_items AS work
    LEFT JOIN download_tasks AS task ON task.id=work.execution_id
    JOIN output_metadata AS row ON row.batch=work.batch_id AND row.series=work.series_id AND row.episode=work.episode_id
    JOIN download_batches AS batch ON batch.id=work.batch_id
    WHERE work.data_type=? AND (work.execution_id IS NULL OR
      (json_extract(task.payload,'$.active')=1 AND json_extract(task.payload,'$.status')!='running'))
      AND (${activeWork.replace(/status|retry_at/g, name => 'work.' + name)})
      AND NOT COALESCE(json_extract(batch.payload, '$.paused'), 0)
      AND json_extract(batch.payload, '$.cancelledAt') IS NULL
      AND NOT EXISTS (SELECT 1 FROM collection_work_items AS prior
        WHERE prior.source=work.source AND prior.series_id=work.series_id AND prior.episode_id=work.episode_id
        AND prior.data_type=work.data_type AND prior.rowid<work.rowid
        AND (${activeWork.replace(/status|retry_at/g, name => 'prior.' + name)})
        AND NOT EXISTS (SELECT 1 FROM download_batches AS held WHERE held.id=prior.batch_id AND
          (json_extract(held.payload,'$.paused') OR json_extract(held.payload,'$.cancelledAt') IS NOT NULL)))
      AND NOT EXISTS (SELECT 1 FROM output_plans AS plan WHERE plan.batch=work.batch_id AND plan.series=work.series_id
        AND json_type(plan.directory,'$.planning')='object')
    ORDER BY work.retry_at, work.rowid LIMIT 1`);
  const checkpointKey = (row, part) => part.endsWith(':publication')
    ? row.owner || row.batch : row.execution_id || row.batch;
  const checkpointCleanup = db.prepare(`DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=?
    AND part IN (?, ? || ':partial')`);
  const checkpointCommit = db.prepare(`UPDATE output_checkpoints SET payload=json_set(payload, '$.committed', 1)
    WHERE batch=? AND series=? AND episode=? AND part=? || ':publication'`);
  const pendingPublicationCleanup = db.prepare(`SELECT batch, series, episode, part, payload FROM output_checkpoints
    WHERE part IN ('base:publication','comments:publication','danmaku:publication')
      AND json_extract(payload, '$.committed')=1`);
  const eraseCheckpoint = db.prepare('DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=? AND part=?');
  const publishedRefresh = db.prepare(`SELECT 1 FROM collection_work_items WHERE source=? AND series_id=? AND data_type=?
    AND episode_id=? AND refresh=1 AND status='completed' AND published_identity=? LIMIT 1`);
  const markInvalidArtifact = db.prepare(`UPDATE artifacts SET status='invalid' WHERE source=? AND series_id=? AND episode_id=?
    AND kind=? AND identity=? AND status='ready'`);
  const replacingArtifact = db.prepare(`SELECT 1 FROM collection_work_items AS work JOIN output_checkpoints AS receipt
    ON receipt.batch=work.batch_id AND receipt.series=work.series_id AND receipt.episode=work.episode_id
      AND receipt.part=(CASE work.data_type WHEN 'metadata' THEN 'base' ELSE work.data_type END) || ':publication'
    WHERE work.source=? AND work.series_id=? AND work.episode_id=? AND work.data_type=?
      AND (${activeWork.replace(/status|retry_at/g, name => 'work.' + name)})
      AND json_extract(receipt.payload, '$.relativePath')=? AND json_extract(receipt.payload, '$.previous.identity')=? LIMIT 1`);
  function checkedArtifact(root, source, series, episode, type, index, verified) {
    if (!root) return null;
    const row = readArtifact.get(source, series, episode, type);
    if (row?.status !== 'ready') return null;
    const unchanged = verified && verified.identity === row.identity && verified.size === row.size &&
      verified.relative_path === row.relative_path && verified.episode_index === row.episode_index;
    if (!currentArtifact(root, row, { identityOnly: !!unchanged })) {
      // A different batch may plan while a replacement is visible but its SQLite registration is still pending.
      if (type === 'media' || !replacingArtifact.get(source, series, episode, type, row.relative_path, row.identity))
        markInvalidArtifact.run(source, series, episode, type, row.identity);
      return null;
    }
    return index == null || row.episode_index === index ? row : null;
  }

  function storeWorkSummary(batch, series, episode, refresh = true) {
    const stored = readMetadata.get(batch, series, episode);
    const rows = [...readParts.all(batch, series, episode), ...JSON.parse(stored.reused_parts)
      .map(part => ({ part, status: 'completed', attempts: 0, retry_at: 0 }))];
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
    const input = JSON.parse(stored.payload);
    if (refresh) {
      for (const type of new Set(['metadata', ...rows.map(row => artifactKind(row.part)), 'media']))
        collection.refresh(collection.key(batch, input.source, series, type));
    }
    return { status, retryAt, error, parts };
  }

  function insertWork(batch, series, work, { retry = false, audit = false, onlyPart, checked } = {}) {
    const episode = work.episodeId;
    const job = JSON.parse(readBatch.get(batch).payload);
    const inserted = writeMetadataWork.run(batch, series, episode, JSON.stringify(work)).changes;
    const stored = readMetadata.get(batch, series, episode);
    const reused = new Set(JSON.parse(stored.reused_parts));
    const index = work.episode ? Number(work.episode.vid_index) : null;
    let changed = !!inserted;
    for (const part of episode ? work.parts || METADATA_PARTS : ['base']) {
      if (onlyPart && part !== onlyPart) continue;
      const type = artifactKind(part);
      const id = collection.key(batch, work.source, series, type);
      const step = collection.child(...collection.target(id, episode));
      const refresh = Boolean(work.refresh || audit && (work.legacyIdentity !== JSON.parse(stored.payload).legacyIdentity || step));
      if (step && !((retry || audit) && !step.retry_at &&
        (['failed','partial','skipped'].includes(step.status) || audit && step.status === 'completed'))) continue;
      if (!refresh && (checked ? checked(work, id[1], type, index) : checkedArtifact(job.root, id[1], series, episode, type, index))) {
        changed = collection.reuse(id, episode, { clearWork: true }) || changed;
        reused.add(part);
      } else {
        reused.delete(part);
        collection.put(id, episode, index, { status: 'pending', refresh });
        if (job.origin?.kind === 'service' && job.origin.type === 'outputs')
          executions.bind(job, id[1], series, type, episode, index, refresh);
        changed = true;
      }
    }
    if (!inserted && (retry || audit) && work.legacyTaskId &&
        !readParts.all(batch, series, episode).some(row => row.status === 'running')) {
      const existing = JSON.parse(stored.payload);
      if (existing.legacyTaskId && existing.legacyIdentity !== work.legacyIdentity)
        db.prepare('UPDATE output_metadata SET payload=? WHERE batch=? AND series=? AND episode=?')
          .run(JSON.stringify(work), batch, series, episode);
    }
    if (changed) {
      db.prepare('UPDATE output_metadata SET reused_parts=? WHERE batch=? AND series=? AND episode=?')
        .run(JSON.stringify([...reused]), batch, series, episode);
      storeWorkSummary(batch, series, episode, !onlyPart);
    }
    return changed;
  }

  const writeBatch = db.prepare('INSERT INTO download_batches VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
  function saveBatch(batch) {
    const previous = readBatch.get(batch.id);
    const before = previous && JSON.parse(previous.payload);
    const result = writeBatch.run(batch.id, JSON.stringify(batch));
    const controlChanged = before?.paused !== batch.paused || before?.cancelledAt !== batch.cancelledAt;
    const retryChanged = ['retrySeries','retryAt','seriesAttempts','error','directoryCode'].some(field => before?.[field] !== batch[field]);
    if (controlChanged || retryChanged && (before?.retrySeries || batch.retrySeries)) {
      for (const row of collection.rows(batch.id)) {
        if (!controlChanged && row.series_id !== before?.retrySeries && row.series_id !== batch.retrySeries) continue;
        const id = collection.key(batch.id, row.source, row.series_id, row.data_type);
        collection.ensure(id, { ...batchControl(batch), ...directoryRetry(batch, row.series_id) });
        collection.refresh(id);
      }
    }
    return result;
  }
  const readBatch = db.prepare('SELECT payload FROM download_batches WHERE id=?');
  const serviceBatchPage = db.prepare(`SELECT payload FROM download_batches
    WHERE json_extract(payload, '$.origin.kind')='service' ORDER BY rowid DESC LIMIT ? OFFSET ?`);
  const programmeProgress = db.prepare(`SELECT i.series, i.status AS admission,
    MAX(t.updated_at) AS updatedAt,
    MAX(t.status IN ('running','retry')) AS running,
    MAX(t.status IN ('pending','paused')) AS pending,
    MAX(t.status IN ('failed','partial','cancelled')) AS failed,
    MAX(json_extract(t.progress,'$.completed') > 0) AS completed,
    MAX(t.status='skipped' AND json_extract(t.progress,'$.target') > 0) AS skipped,
    COUNT(t.data_type) AS types
    FROM download_batch_items i LEFT JOIN series_tasks t
      ON t.batch_id=i.batch AND t.series_id=i.series
    WHERE i.batch=? GROUP BY i.series`);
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
  const readCatalog = db.prepare('SELECT episodes FROM download_batch_catalog WHERE batch=? AND series=?');
  const writeCatalog = db.prepare('INSERT INTO download_batch_catalog VALUES (?, ?, ?) ON CONFLICT(batch, series) DO UPDATE SET episodes=excluded.episodes');
  const eraseCatalog = db.prepare('DELETE FROM download_batch_catalog WHERE batch=?');
  function taskConsumers(task) {
    const rows = task.downloadAttempt ? readConsumers.all(task.id, task.downloadAttempt) : legacyConsumers.all(task.id);
    return [...new Set([task.desktopBatchId, ...rows.map(row => row.batch)].filter(Boolean))];
  }
  function rememberTaskCompletion(task) {
    const metadata = completedMetadata(task);
    for (const batch of taskConsumers(task)) addTaskCompletion.run(batch, task.id, metadata, batch);
    if (metadata) setLinkedMetadata.run(metadata, task.id, task.id);
  }
  const mediaWork = db.prepare("SELECT * FROM collection_work_items WHERE media_task_id=? AND data_type='media'");
  const completedInBatch = db.prepare('SELECT 1 FROM download_batch_task_completions WHERE batch=? AND task=?');
  const mediaEpisode = task => String(task.hongguoInfo?.vid || task.id);
  const batchControl = batch => ({ control: batch.cancelledAt ? 'cancelled' : batch.paused ? 'paused' : null });
  const directoryRetry = (batch, series) => ({ retryAt: batch.retrySeries === series ? batch.retryAt || 0 : 0,
    attempts: batch.retrySeries === series ? batch.seriesAttempts || 0 : 0,
    directoryCode: batch.retrySeries === series ? batch.directoryCode || null : null,
    directoryError: batch.retrySeries === series ? batch.error : null });
  function enabledTypes(batch, series) {
    const origin = batch.origin || {};
    if (origin.type !== 'outputs') return origin.kind === 'automatic' ? BATCH_TASK_TYPES.slice(1) : BATCH_TASK_TYPES;
    return outputTaskTypes(origin, series);
  }

  function syncDirectory(batch, item, status, error) {
    const series = item.seriesId;
    const plan = readOutputPlan.get(batch.id, series);
    const directory = plan && JSON.parse(plan.directory);
    for (const type of enabledTypes(batch, series)) {
      const id = collection.key(batch.id, item.source || batch.origin?.source, series, type);
      collection.ensure(id, { ...batchControl(batch), ...directoryRetry(batch, series), operation: batch.operation || (batch.origin?.resumeBatch ? 'update' : 'download'), legacy: batch.origin?.type !== 'outputs',
        preparing: ['pending','planned'].includes(status) && (!directory || type === 'media'), error: status === 'failed' ? error || '剧目目录无法确认' : null,
        ...(type === 'media' && directory && { target: directory.mediaTotal, changed: directory.mediaChanged }),
        ...(type !== 'media' && directory && { changed: directory.missingByType?.[type] || (type === 'metadata' && !directory.missingByType ? directory.metadataChanged : 0) }) });
      collection.refresh(id);
    }
  }

  function syncMedia(batch, task, { reused = false, historic = false, reopen = false } = {}) {
    const series = String(task.hongguoInfo?.series_id || batch.origin?.seriesId || '');
    if (!series || !enabledTypes(batch, series).includes('media')) return;
    const episode = mediaEpisode(task);
    const index = task.hongguoInfo?.vid_index ?? null;
    const id = collection.key(batch.id, null, series, 'media');
    const step = collection.child(...collection.target(id, episode));
    if (!reopen && task.status !== 'completed' && step?.status === 'completed') return;
    collection.ensure(id, { ...batchControl(batch), legacy: batch.origin?.type !== 'outputs' });
    const ready = task.status === 'completed' && (historic || !batch.root || checkedArtifact(batch.root, id[1], series, episode, 'media', index));
    if (reused && ready || !reopen && !step && Object.hasOwn(collection.reused(id), episode)) {
      collection.reuse(id, episode, { delivery: task.id });
    } else {
      const status = historic || ready ? 'completed' : task.resumeAfterRestart && (batch.paused || batch.cancelledAt) ? 'held'
        : task.status === 'completed' ? 'failed' : task.retryAt ? 'retry' : task.status;
      collection.put(id, episode, index, { status, attempts: task.sourceRetries, retryAt: task.retryAt,
        errorCode: task.status === 'completed' && status === 'failed' ? 'ARTIFACT_INVALID' : task.errorCode,
        error: task.error || (task.status === 'completed' && status === 'failed' ? '介质成品未通过校验' : null) }, task.id);
    }
    collection.refresh(id);
  }

  const tasks = records('download_tasks', 'id', false, {
    beforeWrite(task) {
      if (task.status !== 'pending') return;
      const previous = readCompletedTask.get(task.id);
      if (previous) rememberTaskCompletion(JSON.parse(previous.payload));
    },
    afterWrite(task) {
      if (task.status === 'completed') rememberTaskCompletion(task);
      const consumers = new Set(taskConsumers(task));
      for (const id of new Set([...consumers, ...mediaWork.all(task.id).map(row => row.batch_id),
        ...taskBatches.all(task.id).map(row => row.batch)])) {
        const packed = readBatch.get(id);
        if (!packed) continue;
        const batch = JSON.parse(packed.payload);
        if (consumers.has(id) || !completedInBatch.get(id, task.id)) syncMedia(batch, task, {
          reused: task.desktopBatchAdmission === 'existing',
          reopen: consumers.has(id) && task.status === 'pending' && task.desktopBatchId === id && task.desktopBatchRun === batch.run,
        });
        else if (task.hongguoInfo?.series_id) collection.refresh(collection.key(id, null, String(task.hongguoInfo.series_id), 'media'));
      }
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
  const updatePlan = db.prepare('UPDATE output_plans SET directory=? WHERE batch=? AND series=?');
  const unfinished = db.prepare("SELECT * FROM output_plans WHERE json_type(directory,'$.planning')='object'");
  function finishPlan(job, series, plan) {
    const { directory, metadata, reusedMedia } = plan.planning;
    const batch = job.id;
    for (const part of METADATA_PARTS) {
      if (plan.done.includes(part)) continue;
      const targets = metadata.filter(work => (work.episodeId ? work.parts || METADATA_PARTS : ['base']).includes(part));
      if (!targets.length) continue;
      // Parse sidecars before taking a write lock. Inside it, recheck identity or repeat validation.
      const verified = new Map();
      for (const work of targets) {
        if (work.refresh || !job.root) continue;
        const row = readArtifact.get(work.source, series, work.episodeId, artifactKind(part));
        if (currentArtifact(job.root, row)) verified.set(work, row);
      }
      const checked = (work, source, type, index) =>
        checkedArtifact(job.root, source, series, work.episodeId, type, index, verified.get(work));
      transaction(() => {
        for (const work of targets) insertWork(batch, series, work, { onlyPart: part, checked });
        collection.refresh(collection.key(batch, targets[0].source, series, artifactKind(part)));
        plan.done.push(part);
        updatePlan.run(JSON.stringify(plan), batch, series);
      });
    }
    transaction(() => {
      updatePlan.run(JSON.stringify(directory), batch, series);
      const item = db.prepare('SELECT item FROM download_batch_items WHERE batch=? AND series=?').get(batch, series);
      if (!item) return;
      const input = JSON.parse(item.item);
      const id = collection.key(batch, input.source, series, 'media');
      for (const vid of reusedMedia) collection.reuse(id, vid);
      syncDirectory(job, input, 'planned');
    });
  }

  function saveItem(id, { item, offset, detail, status, error }) {
    updateItem.run(status, offset, detail ? JSON.stringify(detail) : null, error || null, id, item.seriesId);
    const row = readBatch.get(id);
    if (row) syncDirectory(JSON.parse(row.payload), item, status, error);
  }
  function linkTasks(id, taskIds) {
    for (const task of taskIds) addMembership.run(id, task);
  }
  function append(batch, entries, start) {
    let added = 0;
    for (const [index, entry] of entries.entries()) {
      const result = addItem.run(batch.id, entry.item.seriesId, start + index, JSON.stringify(entry.item), 'pending',
        entry.detail ? JSON.stringify(entry.detail) : null);
      if (result.changes) syncDirectory(batch, entry.item, 'pending');
      if (batch.update && result.changes) {
        added++;
        writeCatalog.run(batch.id, entry.item.seriesId, '[]');
      }
    }
    return added;
  }
  try {
    transaction(() => {
      if (!db.prepare('SELECT 1 FROM initialized WHERE id=5').get()) {
        for (const row of db.prepare(`SELECT item.*, batch.payload FROM download_batch_items AS item
            JOIN download_batches AS batch ON batch.id=item.batch`).iterate()) {
          syncDirectory(JSON.parse(row.payload), JSON.parse(row.item), row.status, row.error);
        }
        for (const row of legacyMetadataParts(db)) {
          const input = JSON.parse(row.payload);
          const id = collection.key(row.batch, input.source, row.series, artifactKind(row.part));
          collection.put(id, row.episode, input.episode?.vid_index, { status: row.status === 'running' ? 'pending' : row.status,
            attempts: row.attempts, retryAt: row.retry_at, error: row.error, refresh: Boolean(input.refresh) });
        }
        for (const row of db.prepare('SELECT batch,series,episode FROM output_metadata').iterate())
          storeWorkSummary(row.batch, row.series, row.episode);
        for (const row of db.prepare(`WITH associations(batch,task) AS (
            SELECT batch,task FROM download_batch_tasks UNION
            SELECT json_extract(payload,'$.desktopBatchId'),id FROM download_tasks WHERE json_extract(payload,'$.desktopBatchId') IS NOT NULL
          ) SELECT b.payload AS batch,t.payload AS task FROM associations
            JOIN download_batches AS b ON b.id=associations.batch JOIN download_tasks AS t ON t.id=associations.task`).iterate()) {
          const batch = JSON.parse(row.batch), task = JSON.parse(row.task);
          syncMedia(batch, task, { historic: task.status === 'completed' ||
            !!completedInBatch.get(batch.id, task.id) && !taskConsumers(task).includes(batch.id) });
        }
        db.exec('INSERT INTO initialized VALUES (5)');
      }
      executions.recover();
      const interrupted = db.prepare(`UPDATE collection_work_items SET status='pending' WHERE media_task_id IS NULL AND status='running'
        RETURNING batch_id,series_id,episode_id`).all();
      for (const row of interrupted) storeWorkSummary(row.batch_id, row.series_id, row.episode_id);
      for (const row of db.prepare(`SELECT work.*,job.payload FROM collection_work_items AS work
          JOIN download_batches AS job ON job.id=work.batch_id WHERE work.execution_id IS NULL AND work.data_type!='media'
          AND (${activeWork.replace(/status|retry_at/g, name => 'work.' + name)})
          AND json_extract(job.payload,'$.origin.kind')='service' AND json_extract(job.payload,'$.origin.type')='outputs'
          ORDER BY work.rowid`).all()) {
        executions.bind(JSON.parse(row.payload), row.source, row.series_id, row.data_type, row.episode_id,
          row.episode_index, row.refresh, row);
        storeWorkSummary(row.batch_id, row.series_id, row.episode_id);
      }
    });
    for (const row of unfinished.all())
      finishPlan(JSON.parse(readBatch.get(row.batch).payload), row.series, JSON.parse(row.directory));
  } catch (error) {
    db.close();
    throw error;
  }

  const setCooldown = db.prepare(`INSERT INTO upstream_cooldowns (scope, until, attempts) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET until=excluded.until, attempts=excluded.attempts`);
  const listCooldowns = db.prepare('SELECT scope, until, attempts FROM upstream_cooldowns');
  const clearCooldown = db.prepare('DELETE FROM upstream_cooldowns WHERE scope=?');
  return {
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
    planOutputs(batch, series, directory, metadata, reusedMedia = []) {
      const plan = { planning: { directory, metadata, reusedMedia }, done: [] };
      const stored = readOutputPlan.get(batch, series);
      const current = stored ? JSON.parse(stored.directory) : plan;
      if (!current.planning) return;
      if (!stored) writeOutputPlan.run(batch, series, JSON.stringify(plan));
      finishPlan(JSON.parse(readBatch.get(batch).payload), series, current);
    },
    enqueueMetadata(batch, series, metadata, options) {
      return transaction(() => metadata.map(work => insertWork(batch, series, work, options)).some(Boolean));
    },
    getMetadataWork(batch, series, episode) { return readMetadata.get(batch, series, episode); },
    hasFreshUpdate(batch, artifact) {
      if (!artifact?.collected_at) return false;
      const job = JSON.parse(readBatch.get(batch).payload);
      return job.operation === 'update' && Date.parse(artifact.collected_at) >= job.createdAt &&
        !!publishedRefresh.get(artifact.source, artifact.series_id, artifact.kind, artifact.episode_id, artifact.identity);
    },
    nextMetadataPart(part) { return readNextPart.get(artifactKind(part)); },
    saveMetadataPart(row, result, artifacts = [], finalizePublication = false) {
      const saved = transaction(() => {
        const record = readMetadata.get(row.batch, row.series, row.episode);
        if (!record) return null;
        const input = JSON.parse(record.payload);
        const id = collection.key(row.batch, input.source, row.series, artifactKind(row.part));
        const goal = collection.target(id, row.episode);
        const work = collection.child(...goal);
        if (!work) return null;
        const consumers = executions.advance(row, work, result);
        if (!consumers) return null;
        for (const artifact of artifacts) saveArtifact(artifact);
        const job = JSON.parse(readBatch.get(row.batch).payload);
        if (result.status === 'completed' && job.root && !checkedArtifact(job.root, id[1], row.series, row.episode,
          id[3], work.episode_index)) throw new Error('元数据成品未通过校验');
        const published = result.status === 'completed' && artifacts.find(artifact =>
          artifact.kind === id[3] && artifact.collectedAt);
        const owner = row.owner || row.batch;
        if (finalizePublication) checkpointCommit.run(owner, row.series, row.episode, row.part);
        if (result.status === 'completed') {
          checkpointCleanup.run(work.execution_id || owner, row.series, row.episode, row.part, row.part);
          if (!row.episode) eraseCheckpoint.run(work.execution_id || owner, row.series, row.episode, 'document');
        }
        let summary;
        for (const consumer of consumers) {
          const batch = consumer.batch_id;
          collection.put(collection.key(batch, consumer.source, row.series, id[3]), row.episode, consumer.episode_index,
            published && consumer.refresh ? { ...result, publishedIdentity: JSON.stringify(published.identity) } : result);
          const progress = storeWorkSummary(batch, row.series, row.episode);
          if (batch === row.batch) summary = progress;
          if (progress.status === 'completed' && !consumer.execution_id)
            db.prepare("DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=? AND part NOT LIKE '%:publication'")
              .run(batch, row.series, row.episode);
        }
        return summary;
      });
      if (saved && row.revision != null && result.status === 'running') row.revision++;
      return saved;
    },
    programmeProgress(id) { return programmeProgress.all(id); },
    seriesTasks(id, page) { return collection.summaries(id, page); },
    batchTasks(id, programs = collection.summaries(id)) {
      const row = readBatch.get(id);
      return row ? collection.aggregate(id, programs, JSON.parse(row.payload)) : {};
    },
    checkedArtifact,
    registerArtifacts(artifacts) { transaction(() => { for (const artifact of artifacts) saveArtifact(artifact); }); },
    hasPendingMetadataArtifact(series, episode) {
      return !!db.prepare("SELECT 1 FROM output_metadata WHERE series=? AND episode=? AND status IN ('pending','retry') LIMIT 1")
        .get(series, episode);
    },
    outputPlan(batch, series) {
      const row = readOutputPlan.get(batch, series);
      const plan = row && JSON.parse(row.directory);
      return plan && !plan.planning ? plan : null;
    },
    knownDirectory(root, source, series) {
      const saved = db.prepare(`SELECT json_extract(p.directory,'$.detail') AS detail
        FROM output_plans AS p JOIN download_batches AS b ON b.id=p.batch
        JOIN download_batch_items AS i ON i.batch=p.batch AND i.series=p.series
        WHERE p.series=? AND json_extract(b.payload,'$.root')=? AND json_extract(i.item,'$.source')=?
          AND json_extract(b.payload,'$.origin.kind')='service' AND json_type(p.directory,'$.detail')='object'
          AND json_extract(p.directory,'$.detail.series_id')=?
        ORDER BY p.rowid DESC LIMIT 1`).get(series, root, source, series);
      return saved ? JSON.parse(saved.detail) : null;
    },
    metadataCheckpoint(row, part, data) {
      if (data !== undefined) {
        if (!readMetadata.get(row.batch, row.series, row.episode)) return;
        if (!executions.current(row)) throw new Error('采集任务已变更，拒绝写入旧断点');
        db.prepare(`INSERT INTO output_checkpoints VALUES (?,?,?,?,?) ON CONFLICT(batch,series,episode,part)
          DO UPDATE SET payload=excluded.payload`).run(checkpointKey(row, part), row.series, row.episode, part, JSON.stringify(data));
        return;
      }
      const found = db.prepare('SELECT payload FROM output_checkpoints WHERE batch=? AND series=? AND episode=? AND part=?')
        .get(checkpointKey(row, part), row.series, row.episode, part);
      return found ? JSON.parse(found.payload) : null;
    },
    committedMetadataPublications() { return pendingPublicationCleanup.all(); },
    clearMetadataCheckpoint(row, part) { eraseCheckpoint.run(checkpointKey(row, part), row.series, row.episode, part); },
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
    close() { db.close(); },
    initialize(legacy = {}) {
      transaction(() => {
        if (db.prepare('SELECT 1 FROM initialized WHERE id=1').get()) return;
        tasks.insert(legacy.tasks || []);
        series.insert(legacy.series || []);
        db.exec('INSERT INTO initialized VALUES (1)');
      });
    },
    tasks, series, videoQueue: createVideoQueue(db, transaction, tasks.write),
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
        for (const table of ['output_plans', 'output_metadata', 'output_checkpoints'])
          db.prepare(`DELETE FROM ${table} WHERE batch=?`).run(id);
        db.prepare('DELETE FROM collection_work_items WHERE batch_id=?').run(id);
        db.prepare('DELETE FROM series_tasks WHERE batch_id=?').run(id);
        return true;
      });
    },
    saveBatch(batch) { return transaction(() => saveBatch(batch)); },
    saveBatches(batches) { transaction(() => { for (const batch of batches) saveBatch(batch); }); },
    appendBatchPage(batch, entries) {
      transaction(() => {
        const added = append(batch, entries, nextSequence.get(batch.id).value);
        saveBatch(batch.update ? { ...batch, update: { ...batch.update, newSeries: batch.update.newSeries + added } } : batch);
      });
    },
    getBatch(id) { const row = readBatch.get(id); return row ? JSON.parse(row.payload) : null; },
    listBatches() { return db.prepare('SELECT payload FROM download_batches ORDER BY rowid DESC').all().map(row => JSON.parse(row.payload)); },
    serviceBatchPage(offset, limit) { return serviceBatchPage.all(limit, offset).map(row => JSON.parse(row.payload)); },
    listBatchItems(id, limit, offset) {
      return listItems.all(id, limit, offset).map(row => ({ item: JSON.parse(row.item), status: row.status, error: row.error }));
    },
    hasItem(id, seriesId) { return !!findItem.get(id, seriesId); },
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
    saveItem(id, entry) { return transaction(() => saveItem(id, entry)); },
    commitItem(id, entry, taskIds, count, admissions = [], episodeNumbers, skipped = [], artifacts = []) {
      transaction(() => {
        saveItem(id, entry);
        linkTasks(id, taskIds);
        for (const artifact of artifacts) saveArtifact(artifact);
        const current = readBatch.get(id);
        const batch = JSON.parse(current.payload);
        const confirmedUpdate = !!entry.confirmed?.id && entry.confirmed.id === batch.preview?.id;
        for (const taskId of taskIds) {
          const record = readTask.get(taskId);
          if (!record) continue;
          const task = JSON.parse(record.payload);
          const admission = admissions.find(value => value.taskId === taskId);
          const alreadyDone = completedInBatch.get(id, taskId) && !taskConsumers(task).includes(id);
          syncMedia(batch, task, { reused: ['existing', 'shared'].includes(admission?.kind), historic: !!alreadyDone, reopen: confirmedUpdate });
        }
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
        if (taskIds.length) collection.refresh(collection.key(id, entry.item.source, entry.item.seriesId, 'media'));
        saveBatch({ ...batch, retryAt: null, retrySeries: null, seriesAttempts: 0, error: null,
          admitted: (batch.admitted || 0) + count });
      });
    },
    countItems(id) {
      const counts = { pending: 0, submitted: 0, failed: 0 };
      for (const { status, count } of countItemStatuses.all(id))
        counts[status] = count;
      return counts;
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
    taskConsumers,
  };
}

function readDownloadSnapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const read = (table, filter = '') => db.prepare(`SELECT payload FROM ${table}${filter} ORDER BY rowid`).all().map(row => JSON.parse(row.payload));
    return { tasks: read('download_tasks', ' WHERE ' + VIDEO), series: read('download_series') };
  } finally { db.close(); }
}

module.exports = { DOWNLOAD_STATE_FILE, openDownloadState, readDownloadSnapshot, METADATA_PARTS, metadataParts, artifactKind };
