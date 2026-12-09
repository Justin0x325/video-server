// SPDX-License-Identifier: GPL-3.0-only
// One-time migration for the current four-ranking run.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const { readFileIdentity } = require('../src/native/file-identity.js');
const { idEpisodeFilename } = require('../src/native/download-names.js');

const stateName = '.hongguo-rank-state';
const dbName = 'download-state.sqlite';
const markerName = 'rank-run.txt';
const receiptName = 'migration-receipt.json';
const tables = ['download_batch_items', 'download_batch_tasks', 'download_batch_task_completions',
  'download_task_consumers', 'download_batch_admissions', 'download_batch_catalog', 'download_batch_check_items'];
const categories = ['hot-drama', 'hot-real-drama', 'hot-comic-drama', 'hot-ai-drama'];
const targetPattern = /^\d+\/(?:[1-9]\d*_\d+(?:\.mp4|_metadata\.json)|\d+_metadata\.json)$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function exists(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function openStoppedState(state) {
  check(fs.lstatSync(state).isDirectory() && fs.realpathSync(state) === state, `无效的状态目录：${state}`);
  const file = path.join(state, 'service-lock.sqlite');
  check(!exists(file) || fs.lstatSync(file).isFile(), 'Worker 锁文件异常');
  const lock = new DatabaseSync(file);
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    if (error.errcode === 5 || error.errcode === 6 || /locked/i.test(error.message))
      throw new Error(`Worker 仍在运行，等它退出后重试：${state}`);
    throw error;
  }
}

function sync(file) {
  const handle = fs.openSync(file, 'r');
  try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
}

function same(expected, actual) {
  return Boolean(expected?.contentHash) && ['dev', 'ino', 'size', 'mtimeNs', 'birthtimeNs', 'contentHash']
    .every(key => expected[key] === actual[key]);
}

function localIdentity(file) {
  check(fs.realpathSync(file) === file, `跳过含符号链接的路径：${file}`);
  return readFileIdentity(file);
}

function identifyEpisode(task) {
  const { series_id, vid, vid_index } = task.hongguoInfo || {};
  const series = String(series_id), episode = String(vid);
  const filename = idEpisodeFilename(vid_index, episode);
  check(/^\d+$/.test(series) && /^\d+$/.test(episode) && filename && !task.nasDestination,
    `遇到不属于四榜布局的任务：${task.id}`);
  return { series, episode, relative: `${series}/${filename}` };
}

function readPlan(db, oldRoot, runId) {
  check(/^[a-f0-9]{32}$/.test(runId), '没有有效的当前四榜轮次');
  const jobs = new Map();
  const jobRow = db.prepare('SELECT payload FROM download_batches WHERE id=?');
  for (const category of categories) {
    const id = createHash('sha256').update(`hongguo-service:hot-rank:${runId}:${category}`).digest('hex');
    const row = jobRow.get(id);
    if (!row) continue;
    const job = JSON.parse(row.payload);
    check(job.origin?.kind === 'service' && job.origin?.type === 'category' && job.origin?.request?.source === 'hongguo'
      && job.origin.request.category === category && fs.realpathSync(job.root) === oldRoot && !job.cancelledAt,
    `当前轮次的 ${category} 批次与输入不符或已取消`);
    jobs.set(id, job);
  }
  check(jobs.size, '旧数据库里没有本轮批次');
  const startedAt = Math.min(...[...jobs.values()].map(job => Number(job.createdAt)));
  check(Number.isSafeInteger(startedAt) && startedAt > 0, '当前轮次缺少可靠的创建时间');
  const startedAtNs = BigInt(startedAt) * 1_000_000n;
  const members = new Map(), admissions = new Map();
  function attach(task, batch) {
    if (!members.has(task)) members.set(task, new Set());
    members.get(task).add(batch);
  }
  const linked = db.prepare('SELECT task FROM download_batch_tasks WHERE batch=?');
  const admitted = db.prepare('SELECT task, kind FROM download_batch_admissions WHERE batch=? AND run=?');
  for (const [id, job] of jobs) {
    for (const { task } of linked.all(id)) attach(task, id);
    for (const { task, kind } of admitted.all(id, job.run)) {
      if (!admissions.has(task)) admissions.set(task, new Map());
      admissions.get(task).set(id, kind);
      attach(task, id);
    }
  }
  const tasks = new Map();
  for (const { id, payload } of db.prepare('SELECT id, payload FROM download_tasks').iterate()) {
    const task = JSON.parse(payload);
    if (task.desktopBatchRun && task.desktopBatchRun === jobs.get(task.desktopBatchId)?.run) attach(id, task.desktopBatchId);
    if (members.has(id)) tasks.set(id, task);
  }
  check(tasks.size === members.size, '有批次指向不存在的下载任务，无法安全迁移');
  console.log(`已读取 ${jobs.size} 个榜单、${tasks.size} 个分集任务，开始核对原目录的文件身份。`);
  const moves = new Map(), episodes = [], uniquePaths = new Set();
  const counts = { videos: 0, seriesJson: 0, episodeJson: 0, reused: 0, unverified: 0, pending: 0, bytes: 0 };
  let checked = 0, lastProgress = Date.now();
  function addMove(relative, identity) {
    if (moves.has(relative)) return;
    moves.set(relative, { relative, source: identity });
    counts.bytes += Number(identity.size);
  }
  function addJson(relative, match) {
    if (moves.has(relative)) return true;
    const file = path.join(oldRoot, relative);
    if (!exists(file)) return false;
    try {
      const identity = localIdentity(file);
      check(Number(identity.size) <= 32 * 1024 * 1024, 'JSON 过大');
      if (BigInt(identity.mtimeNs) < startedAtNs) return false;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!match(data) || !same(identity, localIdentity(file))) return false;
      addMove(relative, identity);
      return true;
    } catch (_) { return false; }
  }
  for (const [id, task] of tasks) {
    const claims = admissions.get(id) || new Map();
    const { series, episode, relative } = identifyEpisode(task);
    check(!uniquePaths.has(relative), `本轮有多个任务指向同一分集：${relative}`);
    uniquePaths.add(relative);
    const owner = task.desktopBatchId;
    const file = path.join(oldRoot, relative);
    const ownDownload = ['downloaded', 'repaired'].includes(claims.get(owner))
      && task.desktopBatchRun === jobs.get(owner)?.run && task.desktopBatchResult === 'downloaded';
    let keepVideo = false;
    if (task.status === 'completed' && ownDownload && !task.pathConflict && task.savePath === file && task.fileIdentity?.contentHash) {
      try {
        const identity = localIdentity(file);
        if (same(task.fileIdentity, identity)) {
          keepVideo = true;
          addMove(relative, identity);
          counts.videos++;
        }
      } catch (_) {}
    }
    if (!keepVideo) {
      if (task.status !== 'completed') counts.pending++;
      else if (!ownDownload && (task.desktopBatchResult === 'existing' || [...claims.values()].includes('existing'))) counts.reused++;
      else counts.unverified++;
    }
    const seriesJson = `${series}/${series}_metadata.json`;
    const episodeJson = relative.replace(/\.mp4$/, '_metadata.json');
    const seriesOk = addJson(seriesJson, data => data.kind === 'series' && data.series_id === series && data.source === 'hongguo');
    const episodeOk = addJson(episodeJson, data => data.kind === 'episode' && data.series_id === series
      && data.episode_id === episode && data.video === path.basename(relative));
    episodes.push({ id, task, relative, keepVideo, keepMetadata: keepVideo && seriesOk && episodeOk,
      members: [...members.get(id)] });
    checked++;
    const now = Date.now();
    if (checked % 250 === 0 || checked === tasks.size || now - lastProgress >= 5000) {
      console.log(`已核对 ${checked}/${tasks.size} 个分集任务，确认可迁移 ${counts.videos} 个 MP4。`);
      lastProgress = now;
    }
  }
  for (const relative of moves.keys()) {
    if (relative.endsWith('.mp4')) continue;
    if (/\/\d+_metadata\.json$/.test(relative)) counts.seriesJson++;
    else counts.episodeJson++;
  }
  return { jobs, episodes, moves: [...moves.values()], counts };
}

function stageFiles(stage, oldRoot, moves) {
  const directories = new Set();
  for (let index = 0; index < moves.length; index++) {
    const entry = moves[index];
    const from = path.join(oldRoot, entry.relative), to = path.join(stage, entry.relative);
    check(same(entry.source, localIdentity(from)), `原文件已变化：${entry.relative}`);
    const directory = path.dirname(to);
    if (!directories.has(directory)) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      directories.add(directory);
    }
    try { fs.linkSync(from, to); } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
      sync(to);
    }
    entry.target = localIdentity(to);
    check(entry.source.size === entry.target.size && entry.source.contentHash === entry.target.contentHash
      && same(entry.source, localIdentity(from)), `复制验证失败：${entry.relative}`);
    if ((index + 1) % 500 === 0) console.log(`已在新目录暂存 ${index + 1}/${moves.length} 个文件`);
  }
  for (const directory of directories) sync(directory);
}

function rewriteState(db, plan, stage, newRoot) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('CREATE TEMP TABLE keep_jobs (id TEXT PRIMARY KEY); CREATE TEMP TABLE keep_tasks (id TEXT PRIMARY KEY)');
    const keepJob = db.prepare('INSERT INTO keep_jobs VALUES (?)');
    const keepTask = db.prepare('INSERT INTO keep_tasks VALUES (?)');
    for (const id of plan.jobs.keys()) keepJob.run(id);
    for (const { id } of plan.episodes) keepTask.run(id);
    for (const table of tables) db.exec(`DELETE FROM ${table} WHERE batch NOT IN (SELECT id FROM keep_jobs)`);
    db.exec('DELETE FROM download_batches WHERE id NOT IN (SELECT id FROM keep_jobs)');
    db.exec('DELETE FROM download_tasks WHERE id NOT IN (SELECT id FROM keep_tasks)');
    const saveJob = db.prepare('UPDATE download_batches SET payload=? WHERE id=?');
    const saveTask = db.prepare('UPDATE download_tasks SET payload=? WHERE id=?');
    const removeCompletion = db.prepare('DELETE FROM download_batch_task_completions WHERE task=?');
    const hasMetadata = db.prepare('PRAGMA table_info(download_batch_task_completions)').all().some(col => col.name === 'metadata');
    const clearMetadata = hasMetadata && db.prepare('UPDATE download_batch_task_completions SET metadata=NULL WHERE task=?');
    const clearAdmission = db.prepare('DELETE FROM download_batch_admissions WHERE task=?');
    const saveAdmission = db.prepare('INSERT OR IGNORE INTO download_batch_admissions (batch, run, task, kind) VALUES (?, ?, ?, ?)');
    const clearConsumers = db.prepare('DELETE FROM download_task_consumers WHERE task=?');
    const saveConsumer = db.prepare('INSERT OR IGNORE INTO download_task_consumers VALUES (?, ?, ?)');
    const saveMembership = db.prepare('INSERT OR IGNORE INTO download_batch_tasks VALUES (?, ?)');
    for (const [id, job] of plan.jobs) saveJob.run(JSON.stringify({ ...job, root: newRoot }), id);
    for (const { id, task, relative, keepVideo, keepMetadata, members } of plan.episodes) {
      const file = path.join(newRoot, relative);
      const directory = path.dirname(file);
      const staged = path.join(stage, relative);
      fs.mkdirSync(path.dirname(staged), { recursive: true, mode: 0o700 });
      const stat = fs.statSync(path.dirname(staged));
      Object.assign(task, { savePath: file, customDir: directory, filename: path.basename(file),
        directoryIdentity: { directory, device: stat.dev, ino: stat.ino }, pathConflict: false });
      delete task.publication;
      delete task.temporaryDownloads;
      if (keepVideo) {
        task.fileIdentity = localIdentity(staged);
        if (!keepMetadata || !task.metadata?.status || task.metadata.status === 'skipped') {
          task.metadata = { status: 'pending' };
          if (clearMetadata) clearMetadata.run(id);
        }
      } else {
        const retryAt = task.resumeRetryAt || task.retryAt;
        const owner = members.includes(task.desktopBatchId) ? task.desktopBatchId : members[0];
        Object.assign(task, { status: 'pending', desktopBatchId: owner, desktopBatchRun: plan.jobs.get(owner).run,
          desktopBatchAdmission: 'download', downloadAttempt: randomUUID(), metadata: { status: 'pending' },
          cancelled: false, progress: 0, receivedBytes: 0, totalBytes: 0, retryAt });
        for (const key of ['fileIdentity', 'actualQuality', 'endTime', 'error', 'desktopBatchResult', 'resumeAfterRestart',
          'resumeRetryAt', 'sourceRetries', 'sourceRetryLimit']) delete task[key];
        removeCompletion.run(id);
        clearAdmission.run(id);
        clearConsumers.run(id);
        for (const batch of members) {
          saveMembership.run(batch, id);
          saveAdmission.run(batch, plan.jobs.get(batch).run, id, batch === owner ? 'download' : 'shared');
          saveConsumer.run(id, task.downloadAttempt, batch);
        }
      }
      saveTask.run(JSON.stringify(task), id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function printCounts(counts) {
  console.log(`移动 ${counts.videos} 个 MP4、${counts.episodeJson} 份分集 JSON、${counts.seriesJson} 份整剧 JSON（${(counts.bytes / 2 ** 30).toFixed(2)} GiB）`);
  console.log(`续跑 ${counts.pending} 个未完成任务，补下 ${counts.reused} 个旧目录复用分集和 ${counts.unverified} 个成品无法核对的分集`);
}

function finishMoves(oldRoot, newRoot, state, receipt) {
  check(receipt.oldRoot === oldRoot && receipt.newRoot === newRoot, '迁移收据与输入目录不符');
  if (receipt.complete) return;
  const originalDirectories = new Set();
  let retained = 0;
  for (const entry of receipt.moves) {
    check(targetPattern.test(entry.relative), '收据中的相对路径无效');
    const oldFile = path.join(oldRoot, entry.relative), newFile = path.join(newRoot, entry.relative);
    if (!exists(oldFile)) continue;
    try {
      check(same(entry.target, localIdentity(newFile)) && same(entry.source, localIdentity(oldFile)), '文件身份变化');
      fs.unlinkSync(oldFile);
      originalDirectories.add(path.dirname(oldFile));
    } catch (error) {
      console.error(`保留原文件 ${entry.relative}：${error.message}`);
      retained++;
    }
  }
  for (const directory of originalDirectories) sync(directory);
  if (retained) throw new Error(`新目录和断点已就绪，但还有 ${retained} 个原文件未移除。请先核对上面的提示。`);
  const file = path.join(state, receiptName), temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ ...receipt, complete: true }), { mode: 0o600 });
  sync(temporary);
  fs.renameSync(temporary, file);
  sync(state);
}

async function migrate(oldArgument, newArgument, apply) {
  const oldRoot = fs.realpathSync(oldArgument);
  const absolute = path.resolve(newArgument);
  const newRoot = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  const within = (parent, child) => parent === child || child.startsWith(parent + path.sep);
  check(!within(oldRoot, newRoot) && !within(newRoot, oldRoot), '新旧目录需要独立');
  const oldState = path.join(oldRoot, stateName), newState = path.join(newRoot, stateName);
  const lock = apply ? openStoppedState(oldState) : null;
  let source, stage, targetLock;
  try {
    if (exists(path.join(newState, receiptName))) {
      targetLock = apply ? openStoppedState(newState) : null;
      const receipt = JSON.parse(fs.readFileSync(path.join(newState, receiptName), 'utf8'));
      check(receipt.oldRoot === oldRoot && receipt.newRoot === newRoot, '该目录已有其他迁移记录');
      printCounts(receipt.counts);
      if (apply) {
        finishMoves(oldRoot, newRoot, newState, receipt);
        console.log('迁移完成，可从新目录续跑四榜。');
      }
      return;
    }
    check(!exists(newRoot) || fs.lstatSync(newRoot).isDirectory() && fs.readdirSync(newRoot).length === 0, '新目录必须为空或尚未创建');
    console.log(apply ? '正在读取本轮四榜的迁移计划。' : '只读预览：正在读取本轮四榜的 SQLite 记录。');
    const runId = fs.readFileSync(path.join(oldState, markerName), 'ascii').trim();
    source = new DatabaseSync(path.join(oldState, dbName), { readOnly: true });
    source.exec('PRAGMA busy_timeout=5000; BEGIN');
    const plan = readPlan(source, oldRoot, runId);
    source.exec('COMMIT');
    printCounts(plan.counts);
    if (!apply) {
      console.log('只读预览。使用 --apply 才执行移动。');
      return;
    }
    stage = fs.mkdtempSync(path.join(path.dirname(newRoot), '.hongguo-migration-'));
    stageFiles(stage, oldRoot, plan.moves);
    const stageState = path.join(stage, stateName);
    fs.mkdirSync(stageState, { mode: 0o700 });
    await backup(source, path.join(stageState, dbName));
    const cloned = new DatabaseSync(path.join(stageState, dbName));
    try { rewriteState(cloned, plan, stage, newRoot); } finally { cloned.close(); }
    for (const name of ['data.json', 'source-packs.json', 'danmaku-client.json']) {
      const from = path.join(oldState, name);
      if (exists(from) && fs.lstatSync(from).isFile()) fs.copyFileSync(from, path.join(stageState, name), fs.constants.COPYFILE_EXCL);
    }
    const receipt = { oldRoot, newRoot, runId, moves: plan.moves, counts: plan.counts };
    fs.writeFileSync(path.join(stageState, markerName), runId + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(stageState, receiptName), JSON.stringify(receipt), { mode: 0o600 });
    for (const name of fs.readdirSync(stageState)) sync(path.join(stageState, name));
    sync(stageState);
    sync(stage);
    targetLock = openStoppedState(stageState);
    fs.renameSync(stage, newRoot);
    stage = null;
    sync(path.dirname(newRoot));
    finishMoves(oldRoot, newRoot, newState, receipt);
    console.log('迁移完成，可从新目录续跑四榜。');
  } finally {
    targetLock?.close();
    source?.close();
    lock?.close();
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
}

const [oldOutput, newOutput, option, ...rest] = process.argv.slice(2);
if (!oldOutput || !newOutput || rest.length || option && option !== '--apply') {
  console.error('用法：node scripts/migrate_hot_rank_downloads.cjs <旧目录> <新目录> [--apply]');
  process.exitCode = 1;
} else {
  migrate(oldOutput, newOutput, option === '--apply').catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
