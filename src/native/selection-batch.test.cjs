const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { readSelectionManifest, readEpisodeDirectory, prepareSelection, submitSelection, createSelectionDirectory, selectionFolderSuffix, indexSelectionDirectories } = require('./selection-batch');
const { downloadIdName, idEpisodeFilename, isIdNamedEpisode } = require('./download-names');

const red = { seriesId: '1234', source: 'hongguo', title: '同名剧', category: '真人剧', genre: '都市' };
const xifan = { seriesId: 'xifan:drama:1234', source: 'xifan', title: '同名剧', category: '都市' };
const hema = { seriesId: 'hema:1234', source: 'hema', title: '同名剧', category: '全部' };

test('episode counts separate listed, available, locked, and missing provider entries', () => {
  const available = { vid: '1', vid_index: 1 }, locked = { vid: '2', vid_index: 2, locked: true };
  assert.deepEqual(readEpisodeDirectory({ series_id: red.seriesId, episode_count: 10, episodes: [available, locked] }, red.seriesId),
    { available: [available], locked: 1, total: 10 });
  assert.equal(readEpisodeDirectory({ series_id: red.seriesId, episodes: [available, { vid: '3', vid_index: 3 }] }, red.seriesId).total, 3);
});

test('download path lookup joins classified and ordinary layouts without borrowing files from other series or episodes', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-download-paths-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sid = '1234', other = '7890';
  const directories = [
    path.join(root, '红果', '真人剧', '都市', `旧归类-${selectionFolderSuffix(sid)}`),
    path.join(root, '红果短剧', `旧剧名-${selectionFolderSuffix(sid)}`),
    path.join(root, '红果短剧', `旧剧名-${selectionFolderSuffix(other)}`),
  ];
  directories.forEach(dir => fs.mkdirSync(dir, { recursive: true }));
  const [classified, ordinary] = directories;
  const episode = { vid: 'ep-2', vid_index: 2 };
  const classifiedFile = path.join(classified, '第002集.mp4');
  const ordinaryFile = path.join(ordinary, '旧剧名_第002集.mp4');
  const foundFiles = new Set([ordinaryFile]);
  const downloadTasks = [];
  const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const serviceOptions = { root, rankDownloadMode: false };
  const vmContext = vm.createContext({
    fs: { existsSync: file => foundFiles.has(file), statSync: () => ({ size: 200000 }) },
    path, createHash: require('node:crypto').createHash, downloadTasks, mergeTasks: [], serviceOptions,
    SELECTION_SOURCE_FOLDERS: { hongguo: '红果', hema: '河马' }, downloadIdName, idEpisodeFilename, isIdNamedEpisode,
    ordinarySourceFolder: () => '红果短剧',
    sanitizeFolderName: value => value || '',
    uniqueEpisodeFilename: (_settings, title, value) => title + '_第' + String(value.vid_index).padStart(3, '0') + '集.mp4',
    isRegularFile: () => true, readDirectoryIdentity: directory => ({ directory }),
    readFileIdentity: () => ({}), fileIdentityMatches: () => true, validateDirectoryIdentity: () => {},
    fileIdentityStillSameObject: () => false,
    verifyDownloadQuality: async () => '720p',
  });
  const functions = [
    main.slice(main.indexOf('function rankSeriesDirectory('), main.indexOf('function seriesDownloadDir(')),
    main.slice(main.indexOf('function selectionEpisodeFilename('), main.indexOf('function taskMatchesEpisode(')),
    main.slice(main.indexOf('function taskMatchesEpisode('), main.indexOf('async function classifyBatchItem')),
  ];
  vm.runInContext(functions.join('\n'), vmContext);
  const candidates = vmContext.localEpisodeCandidates(indexSelectionDirectories(root), {}, sid, '新剧名')(episode);
  assert.equal((await vmContext.reusableLocalEpisode(candidates, sid, episode, '720p')).savePath, ordinaryFile);
  foundFiles.add(classifiedFile);
  assert.equal((await vmContext.reusableLocalEpisode(candidates, sid, episode, '720p')).savePath, classifiedFile);
  downloadTasks.push({ savePath: classifiedFile, hongguoInfo: { series_id: other, vid: episode.vid, vid_index: 2 } });
  downloadTasks.push({ savePath: ordinaryFile, hongguoInfo: { series_id: sid, vid: 'ep-1', vid_index: 1 } });
  assert.equal(await vmContext.reusableLocalEpisode(candidates, sid, episode, '720p'), null);
  await assert.rejects(vmContext.reusableLocalEpisode(candidates, sid, episode, '720p', classifiedFile), /保留原文件/);
  assert.ok(candidates.every(candidate => !candidate.file.startsWith(directories[2] + path.sep)));

  const rankedEpisode = { vid: '7456123456789012345', vid_index: 2 };
  const destination = { root, source: 'hongguo', category: '真人剧', genre: '科幻' };
  const classifiedIdDirectory = path.join(root, '红果', '真人剧', '科幻', sid);
  assert.equal(vmContext.selectionSeriesDirectory(destination, sid), classifiedIdDirectory);
  fs.mkdirSync(classifiedIdDirectory, { recursive: true });
  const idFile = path.join(classifiedIdDirectory, `2_${rankedEpisode.vid}.mp4`);
  foundFiles.add(idFile);
  const idCandidates = vmContext.localEpisodeCandidates(indexSelectionDirectories(root), { root }, sid, '新剧名')(rankedEpisode);
  assert.equal((await vmContext.reusableLocalEpisode(idCandidates, sid, rankedEpisode, '720p', idFile)).savePath, idFile);
  assert.ok(idCandidates.some(candidate => candidate.file === classifiedFile));
  assert.notEqual(downloadIdName('xifan:source:aB'), downloadIdName('xifan:source:ab'));
  assert.ok(!idEpisodeFilename(2, `xifan:source:${'A'.repeat(200)}:${'B'.repeat(200)}`).includes(':'));

  serviceOptions.rankDownloadMode = true;
  assert.equal(vmContext.selectionSeriesDirectory(destination, sid), path.join(root, sid));
  const rankFile = path.join(root, sid, `2_${rankedEpisode.vid}.mp4`);
  const rankedCandidates = vmContext.localEpisodeCandidates(indexSelectionDirectories(root), { root }, sid, '新剧名')(rankedEpisode);
  assert.deepEqual(Array.from(rankedCandidates, candidate => candidate.file), [rankFile]);
  foundFiles.add(rankFile);
  assert.equal((await vmContext.reusableLocalEpisode(rankedCandidates, sid, rankedEpisode, '720p', rankFile)).savePath, rankFile);
  downloadTasks.push({ savePath: rankFile, fileIdentity: {}, hongguoInfo: { ...rankedEpisode, series_id: sid } });
  await assert.rejects(vmContext.reusableLocalEpisode(rankedCandidates, sid, rankedEpisode, '720p', rankFile), /与下载记录不一致/);
});

test('desktop imports v1 manifests with BOM and preserves quality without inheriting their directories', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-import-selection-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const file = path.join(temporary, '选剧清单.json');
  const output = path.join(temporary, 'old-location');
  const write = (manifest) => fs.writeFileSync(file, '\uFEFF' + JSON.stringify(manifest));
  write({ version: 1, output, quality: '720p', items: [red, { ...red, genre: '其他' }, xifan, hema] });
  const imported = await readSelectionManifest(file);
  assert.deepEqual(imported.items.map(item => [item.seriesId, item.category, item.genre]), [
    [red.seriesId, '真人剧', '都市'], [xifan.seriesId, '都市', ''], [hema.seriesId, '全部', ''],
  ]);
  assert.equal(imported.name, '选剧清单.json');
  assert.equal(imported.quality, '720p');
  assert.equal(Object.hasOwn(imported, 'output'), false);
  write({ version: 2, items: [red] });
  await assert.rejects(readSelectionManifest(file), /版本 1/);
  write({ version: 1, items: [red, { ...xifan, source: 'hongguo' }] });
  await assert.rejects(readSelectionManifest(file), /无效的剧集或来源/);
  write({ version: 1, quality: '4k', items: [red] });
  await assert.rejects(readSelectionManifest(file), /清晰度无效/);
});

test('interrupting submission accounts for queued and unsubmitted dramas separately', async () => {
  const plan = await prepareSelection([red, xifan], {
    root: process.cwd(), quality: '720p',
    resolve: item => ({ series_id: item.seriesId, episodes: [{ vid: 'one', vid_index: 1 }] }),
    describe: () => ({ pending: 1 }),
  });
  let stopped = false;
  const result = await submitSelection(plan, {
    enqueue: () => 1,
    cancelled: () => stopped,
    onProgress({ checked, total }) { assert.deepEqual([checked, total], [1, 2]); stopped = true; },
  });
  assert.equal(result.remaining, 1);
  assert.deepEqual(result.rows.map(row => [row.seriesId, row.queued]), [[red.seriesId, 1]]);
});

test('search selections use provider labels and old search placeholders are resolved during preview', async () => {
  const { classifySearchSelection } = await import('./selection-model.mjs');
  assert.deepEqual(classifySearchSelection('hongguo', { tags: ['奇幻', '升级流'], content_type: '1004' }), { category: '奇幻', genre: '' });
  assert.deepEqual(classifySearchSelection('hongguo', { tags: ['漫剧', '奇幻'] }), { category: '漫剧', genre: '奇幻' });
  assert.deepEqual(classifySearchSelection('xifan', { tags: ['全部', '都市'] }), { category: '都市', genre: '' });
  assert.deepEqual(classifySearchSelection('hema'), { category: '未分类', genre: '' });
  const plan = await prepareSelection([{ ...red, category: '搜索结果', genre: '' }], {
    root: process.cwd(), quality: 'auto',
    resolve: item => ({ series_id: item.seriesId, tags: ['奇幻'], episodes: [{ vid: 'one', vid_index: 1 }] }),
    classify(item, detail) {
      assert.equal(item.category, '未分类');
      return classifySearchSelection(item.source, detail);
    },
    describe: () => ({ pending: 1 }),
  });
  assert.equal(plan.summary.rows[0].category, '奇幻');
  assert.equal(plan.plans[0].destination.category, '奇幻');
});

test('rankings classify by drama type and subject and migrate old ranking folders on preview', async () => {
  const { classifyRankingSelection, classifySearchSelection, normalizeSelectionItem } = await import('./selection-model.mjs');
  assert.deepEqual(classifyRankingSelection('hot-real-drama', { tags: ['热门', '都市'] }), { category: '真人剧', genre: '都市' });
  assert.deepEqual(classifyRankingSelection('hot-comic-drama', { tags: ['漫剧', '奇幻'] }), { category: '漫剧', genre: '奇幻' });
  assert.deepEqual(classifyRankingSelection('hot-ai-drama', {}), { category: 'AI剧', genre: '', needsCategoryLookup: true });
  assert.deepEqual(classifyRankingSelection('hot-drama', { tags: ['综合热播榜', '悬疑'] }), { category: '悬疑', genre: '' });
  assert.equal(normalizeSelectionItem({ ...red, category: '综合热播榜', genre: '' }).category, '未分类');
  assert.equal(normalizeSelectionItem({ ...red, category: '奇幻' }).category, '奇幻');
  const plan = await prepareSelection([{ ...red, category: 'AI 热播榜', genre: '' }], {
    root: process.cwd(), quality: 'auto',
    resolve: item => ({ series_id: item.seriesId, tags: ['古装'], episodes: [{ vid: 'one', vid_index: 1 }] }),
    classify(item, detail) {
      assert.equal(item.category, 'AI剧');
      assert.equal(item.needsCategoryLookup, true);
      return classifySearchSelection(item.source, detail, item.category);
    },
    describe: () => ({ pending: 1 }),
  });
  assert.equal(plan.summary.rows[0].category, 'AI剧');
  assert.equal(plan.summary.rows[0].genre, '古装');
  assert.equal(plan.summary.rows[0].needsCategoryLookup, false);
  assert.equal(plan.plans[0].destination.genre, '古装');
});

test('different classifications map to the same source-qualified series without following directory links', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-selection-lookup-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const suffix = selectionFolderSuffix(red.seriesId);
  const previous = path.join(root, '红果', '搜索结果', `旧剧名-${suffix}`);
  const ranking = path.join(root, '红果', '真人热播榜', `旧榜单剧名-${suffix}`);
  const classified = path.join(root, '红果', '漫剧', '奇幻', `新剧名-${suffix}`);
  const different = path.join(root, '红果', '奇幻', `新剧名-${selectionFolderSuffix('5678')}`);
  for (const dir of [previous, ranking, classified, different, path.join(root, '西饭', '其他', `同名剧-${suffix}`)]) fs.mkdirSync(dir, { recursive: true });
  const unrelated = path.join(root, '红果', '奇幻', `链接-${suffix}`);
  fs.symlinkSync(different, unrelated, process.platform === 'win32' ? 'junction' : 'dir');
  const lookup = indexSelectionDirectories(root);
  assert.deepEqual(lookup('红果', red.seriesId).sort(), [previous, ranking, classified].sort());
  assert.deepEqual(lookup('红果', '5678'), [different]);
  assert.deepEqual(lookup('西饭', xifan.seriesId), []);
});

test('whole-series preview retains the first category, skips locked episodes, and isolates provider failures', async () => {
  const entries = [red, { ...red, category: '搜索结果' }, xifan, hema];
  const read = [];
  const plan = await prepareSelection(entries, {
    root: process.cwd(), quality: 'auto',
    resolve(item) {
      read.push(item.seriesId);
      if (item.source === 'xifan') throw new Error('来源暂不可用');
      return { series_id: item.seriesId, series_title: item.title, episodes: [
        { vid: `${item.seriesId}:1`, vid_index: 1, series_id: item.seriesId },
        { vid: `${item.seriesId}:2`, vid_index: 2, series_id: item.seriesId, locked: true },
        { vid: `${item.seriesId}:3`, vid_index: 3, series_id: item.seriesId },
      ] };
    },
    describe({ episodes }) { return { pending: episodes.length }; },
  });
  assert.deepEqual(read, [red.seriesId, xifan.seriesId, hema.seriesId]);
  assert.deepEqual(plan.summary.rows.map(row => [row.category, row.pending, row.locked, row.error]), [
    ['真人剧', 2, 1, undefined], ['都市', undefined, undefined, '来源暂不可用'], ['全部', 2, 1, undefined],
  ]);
  assert.deepEqual(plan.summary.totals, { selected: 3, pending: 4, completed: 0, queued: 0, locked: 2, localFiles: 0, errors: 1, estimatedBytes: null });
  const tasks = [];
  const submitted = await submitSelection(plan, {
    enqueue({ episodes, selectionDestination }) {
      assert.deepEqual(episodes.map(episode => episode.vid_index), [1, 3]);
      assert.ok(['hongguo', 'hema'].includes(selectionDestination.source));
      for (const episode of episodes) tasks.push({ id: episode.vid, hongguoInfo: episode });
      return episodes.length;
    },
    tasks: () => tasks,
  });
  assert.equal(submitted.taskIds.length, 4);
  assert.equal(submitted.rows.filter(row => row.error).length, 1);
});

test('batch preview reads destination space before directory creation and sums only measured new files', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-batch-space-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'not-created', 'downloads');
  const plan = await prepareSelection([red, hema], {
    root, quality: '1080p',
    resolve: item => ({ series_id: item.seriesId, episodes: [{ vid: 'one', vid_index: 1 }] }),
    describe: ({ seriesId }) => seriesId === red.seriesId ? { pending: 1, estimatedBytes: 5_000_000 } : { queued: 1 },
  });
  assert.ok(Number.isSafeInteger(plan.summary.freeBytes) && plan.summary.freeBytes >= 0);
  assert.deepEqual(plan.summary.totals, { selected: 2, pending: 1, completed: 0, queued: 1, locked: 0, localFiles: 0, errors: 0, estimatedBytes: 5_000_000 });
  assert.equal(fs.existsSync(root), false);
});

test('ambiguous episode destinations are rejected before a series can enter the queue', async () => {
  const plan = await prepareSelection([red, xifan], {
    root: process.cwd(), quality: 'auto',
    resolve(item) {
      return { series_id: item.seriesId, episodes: [
        { vid: 'one', vid_index: 1 },
        { vid: 'two', vid_index: 1, ...(item.source === 'xifan' ? { series_id: red.seriesId } : {}) },
      ] };
    },
    describe() { assert.fail('ambiguous catalog must remain outside the plan'); },
  });
  assert.equal(plan.plans.length, 0);
  assert.match(plan.summary.rows[0].error, /重复/);
  assert.match(plan.summary.rows[1].error, /不属于/);
});

test('classified folders stay inside the selected root and reject linked folders', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-selection-test-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'root');
  const directory = path.join(root, '红果', '真人剧', '都市', '剧名-1234');
  assert.equal(createSelectionDirectory(root, directory), fs.realpathSync(directory));
  assert.throws(() => createSelectionDirectory(root, temporary), /分类目录无效/);
  const outside = path.join(temporary, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(root, '西饭'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => createSelectionDirectory(root, path.join(root, '西饭', '都市')), /链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
});
