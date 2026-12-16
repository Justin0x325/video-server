// SPDX-License-Identifier: GPL-3.0-only

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

function hasConfirmedColumn(db) {
  return db.prepare('PRAGMA table_info(download_batch_items)').all().some(column => column.name === 'confirmed');
}

function legacyTableDependencies(db) {
  const dependencies = [];
  if (hasTable(db, 'output_metadata_work') && (!hasTable(db, 'initialized') ||
      !db.prepare('SELECT 1 FROM initialized WHERE id=5').get())) dependencies.push('output_metadata_work');
  if (hasTable(db, 'download_batch_check_items') && !hasConfirmedColumn(db)) dependencies.push('download_batch_check_items');
  return dependencies;
}

function upgradeConfirmedItems(db) {
  if (hasConfirmedColumn(db)) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('ALTER TABLE download_batch_items ADD COLUMN confirmed TEXT');
    if (hasTable(db, 'download_batch_check_items')) db.exec(`
      UPDATE download_batch_items AS item SET confirmed = (
        SELECT json_object('id', json_extract(batch.payload, '$.preview.id'), 'episodes', json(candidate.episodes))
        FROM download_batch_check_items AS candidate JOIN download_batches AS batch ON batch.id=candidate.batch
        WHERE candidate.batch=item.batch AND candidate.series=item.series
          AND json_extract(batch.payload, '$.preview.status') IN ('applying', 'applied')
      ) WHERE item.status IN ('pending', 'failed')`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Read the old per-part state only during the one-time upgrade to collection_work_items.
function* legacyMetadataParts(db) {
  const imported = new Set();
  const key = row => JSON.stringify([row.batch, row.series, row.episode, row.part]);
  if (hasTable(db, 'output_metadata_work')) {
    for (const row of db.prepare(`SELECT work.*, metadata.payload FROM output_metadata_work AS work
      JOIN output_metadata AS metadata USING(batch,series,episode)
      JOIN download_batches AS batch ON batch.id=work.batch ORDER BY work.rowid`).iterate()) {
      imported.add(key(row));
      yield row;
    }
    if (db.prepare('SELECT 1 FROM initialized WHERE id=4').get()) return;
  }
  for (const row of db.prepare(`SELECT m.batch,m.series,m.episode,w.key AS part,m.payload,
      COALESCE(json_extract(w.value,'$.status'),'pending') AS status,
      COALESCE(json_extract(w.value,'$.attempts'),0) AS attempts,
      COALESCE(json_extract(w.value,'$.retryAt'),0) AS retry_at,json_extract(w.value,'$.error') AS error
    FROM output_metadata AS m JOIN download_batches AS b ON b.id=m.batch, json_each(m.parts) AS w
    WHERE w.key IN ('base','comments','danmaku')
    UNION ALL
    SELECT m.batch,m.series,m.episode,part.column1,m.payload,m.status,m.attempts,m.retry_at,m.error
    FROM output_metadata AS m JOIN download_batches AS b ON b.id=m.batch
      CROSS JOIN (VALUES ('base'),('comments'),('danmaku')) AS part
    WHERE m.parts IS NULL AND (part.column1='base' OR m.episode!='' AND
      (json_extract(m.payload,'$.parts') IS NULL OR part.column1 IN (SELECT value FROM json_each(m.payload,'$.parts'))))`).iterate()) {
    if (!imported.has(key(row))) yield row;
  }
}

module.exports = { legacyTableDependencies, upgradeConfirmedItems, legacyMetadataParts };
