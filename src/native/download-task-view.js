const STATUS_ORDER = {
  downloading: 0,
  pending: 1,
  failed: 2,
  stopped: 3,
  completed: 4,
};

function downloadSeriesCatalog(seriesList, tasks) {
  const ids = new Set(tasks.map(task => String(task.hongguoInfo?.series_id || '')));
  const catalog = new Map();
  for (const series of seriesList) {
    const id = String(series.series_id);
    // Archives rebuilt from tasks only know about added episodes.
    if (!(series.updatedAt > 0) || !ids.has(id)) continue;
    const episodes = Array.isArray(series.episodes) ? series.episodes : [];
    const lockedIndices = new Set(), lockedVids = new Set(), lockedEpisodes = new Set();
    for (const episode of episodes) {
      if (episode.locked !== true) continue;
      const index = Number(episode.vid_index), vid = String(episode.vid || '');
      if (Number.isSafeInteger(index) && index > 0) lockedIndices.add(index);
      if (vid) lockedVids.add(vid);
      if (lockedIndices.has(index) || vid) lockedEpisodes.add(lockedIndices.has(index) ? index : vid);
    }
    catalog.set(id, { total: Number(series.total) || episodes.length, lockedCount: lockedEpisodes.size, lockedIndices, lockedVids });
  }
  return catalog;
}

function isCatalogEpisodeLocked(task, catalog) {
  const info = task.hongguoInfo;
  const series = catalog.get(String(info?.series_id));
  return !!series && (series.lockedIndices.has(Number(info?.vid_index)) || series.lockedVids.has(String(info?.vid)));
}

function pathConflicts(tasks) {
  const paths = new Map();
  for (const task of tasks) {
    if (!task?.savePath) continue;
    const info = task.hongguoInfo;
    const episode = JSON.stringify([String(info?.series_id), String(info?.vid), Number(info?.vid_index)]);
    const rows = paths.get(task.savePath) || [];
    rows.push({ task, episode });
    paths.set(task.savePath, rows);
  }
  const conflicts = new Map();
  for (const [file, rows] of paths) {
    if (rows.length > 1 && rows.some(row => row.episode !== rows[0].episode)) {
      conflicts.set(file, new Set(rows.map(row => row.task)));
    }
  }
  return conflicts;
}

function downloadTaskView(tasks, {
  hasCompleteFile,
  xifanTitleConflict = () => false,
  catalog = new Map(),
}) {
  const conflicts = pathConflicts(tasks);
  const sorted = tasks.slice().sort((a, b) => {
    const wa = STATUS_ORDER[a.status] ?? 99;
    const wb = STATUS_ORDER[b.status] ?? 99;
    if (wa !== wb) return wa - wb;
    if (wa <= 1) {
      return (a.hongguoInfo?.vid_index || 0) - (b.hongguoInfo?.vid_index || 0)
        || (a.startTime || 0) - (b.startTime || 0);
    }
    return (b.endTime || b.startTime || 0) - (a.endTime || a.startTime || 0);
  });

  return sorted.map(task => {
    const { cancelSource, writer, ...serializableTask } = task;
    const info = task.hongguoInfo;
    const series = catalog.get(String(info?.series_id));
    if (Number.isSafeInteger(series?.total) && series.total > 0) {
      serializableTask.seriesTotal = series.total;
      serializableTask.seriesLocked = series.lockedCount;
    }
    if (isCatalogEpisodeLocked(task, catalog)) serializableTask.episodeLocked = true;
    if (String(info?.series_id).startsWith('xifan:') && xifanTitleConflict(info)) {
      serializableTask.title = `《${info.series_title}》第${String(info.vid_index).padStart(3, '0')}集`;
    }
    if (task.status === 'completed' && !hasCompleteFile(task, conflicts)) {
      return { ...serializableTask, status: 'failed', progress: 0, qualityNotice: '', error: '本地文件已丢失或路径冲突，请重新下载' };
    }
    return { ...serializableTask, qualityNotice: ['downloading', 'completed'].includes(task.status) ? task.qualityNotice || '' : '' };
  });
}

module.exports = { downloadTaskView, pathConflicts, downloadSeriesCatalog, isCatalogEpisodeLocked };
