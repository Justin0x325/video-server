const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

test('disabled sources are blocked in worker search and catalog requests', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-sources-'));
  const store = require('../store');
  const file = path.join(directory, 'settings.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  store.init(file);
  store.saveSettings({ ...store.getSettings(), builtin_sources: { xifan: false } });
  store.init(file);
  const catalogCalls = [];
  const source = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
  const context = vm.createContext({
    require(name) {
      assert.equal(name, './src/native/xifan');
      return { browseList: options => { catalogCalls.push(options); return { success: true, results: [] }; } };
    },
    getCurrentSettings: () => store.getSettings(), proxyStartupFallback: false,
  });
  for (const name of ['browseListForOptions', 'searchAtSource']) {
    const start = source.indexOf(`async function ${name}(`);
    vm.runInContext(source.slice(start, source.indexOf('\n}', start) + 2), context);
  }
  assert.match((await context.browseListForOptions({ source: 'xifan' })).error, /来源已关闭/);
  await assert.rejects(context.searchAtSource('测试', { source: 'xifan', page: 2 }), /来源已关闭/);
  assert.equal(catalogCalls.length, 0);
  store.saveSettings({ ...store.getSettings(), builtin_sources: { xifan: true } });
  assert.equal((await context.browseListForOptions({ source: 'xifan', page: 2 })).success, true);
  assert.deepEqual(catalogCalls, [{ source: 'xifan', page: 2 }]);
});
