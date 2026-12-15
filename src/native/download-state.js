const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DOWNLOAD_STATE_FILE = 'download-state.sqlite';
const METADATA_PARTS = ['base', 'comments', 'danmaku'];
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
  const writeBatch = db.prepare('INSERT INTO download_batches VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
  const saveBatch = batch => writeBatch.run(batch.id, JSON.stringify(batch));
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
  const tasks = records('download_tasks', 'id', false, {
    beforeWrite(task) {
      if (task.status !== 'pending') return;
      const previous = readCompletedTask.get(task.id);
      if (previous) rememberTaskCompletion(JSON.parse(previous.payload));
    },
    afterWrite(task) {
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
        for (const work of metadata) writeMetadataWork.run(batch, series, work.episodeId, JSON.stringify(work));
      });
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
    metadataWork({ batch, series } = {}) {
      return db.prepare(batch === undefined
        ? `SELECT candidate.* FROM output_metadata AS candidate WHERE candidate.status IN ('pending','retry')
            AND NOT EXISTS (SELECT 1 FROM output_metadata AS prior
              WHERE prior.series=candidate.series AND prior.episode=candidate.episode AND prior.rowid<candidate.rowid
              AND prior.status IN ('pending','retry'))
            ORDER BY candidate.retry_at,candidate.rowid LIMIT 1`
        : 'SELECT * FROM output_metadata WHERE batch=? AND series=? ORDER BY rowid')
        .all(...(batch === undefined ? [] : [batch, series]));
    },
    metadataCheckpoint(row, part, data) {
      if (data !== undefined) {
        db.prepare(`INSERT INTO output_checkpoints VALUES (?,?,?,?,?) ON CONFLICT(batch,series,episode,part)
          DO UPDATE SET payload=excluded.payload`).run(row.batch, row.series, row.episode, part, JSON.stringify(data));
        return;
      }
      const found = db.prepare('SELECT payload FROM output_checkpoints WHERE batch=? AND series=? AND episode=? AND part=?')
        .get(row.batch, row.series, row.episode, part);
      return found ? JSON.parse(found.payload) : null;
    },
    previousMetadataCheckpoint(row, part) {
      const found = db.prepare(`SELECT checkpoint.payload FROM output_checkpoints AS checkpoint
        JOIN output_metadata AS work USING (batch,series,episode)
        WHERE checkpoint.batch!=? AND checkpoint.series=? AND checkpoint.episode=? AND checkpoint.part=?
          AND work.status='failed' ORDER BY work.rowid DESC LIMIT 1`)
        .get(row.batch, row.series, row.episode, part);
      return found ? JSON.parse(found.payload) : null;
    },
    saveMetadataWork(row, result, artifacts = [], part) {
      transaction(() => {
        finishMetadataWork.run(result.status, result.retryAt || 0, result.attempts || 0, result.error || null,
          result.parts ? JSON.stringify(result.parts) : null, row.batch, row.series, row.episode);
        for (const artifact of Array.isArray(artifacts) ? artifacts : [artifacts]) saveArtifact(artifact);
        if (part && result.parts[part].status === 'completed')
          db.prepare('DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=? AND part=?')
            .run(row.batch, row.series, row.episode, part);
        if (result.status === 'completed')
          db.prepare('DELETE FROM output_checkpoints WHERE batch=? AND series=? AND episode=?').run(row.batch, row.series, row.episode);
      });
    },
    listUpstreamCooldowns() { return listCooldowns.all(); },
    saveUpstreamCooldown(scope, { until, attempts }) { setCooldown.run(scope, until, attempts); },
    clearUpstreamCooldown(scope) { clearCooldown.run(scope); },
    close: () => db.close(),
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
        for (const table of ['output_plans', 'output_metadata', 'output_checkpoints'])
          db.prepare(`DELETE FROM ${table} WHERE batch=?`).run(id);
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
