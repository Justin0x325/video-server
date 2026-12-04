const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openDownloadState } = require('./download-state');
const { recoverDownloadPublication } = require('./download-publication');

for (const point of ['writing', 'before-link', 'after-link']) {
  test(`recovers a media publication after a process exit at ${point}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-publish-crash-'));
    const directory = path.join(root, '.hongguo-download-B3oIa7');
    const source = path.join(directory, 'decoded.mp4');
    const destination = path.join(root, '001.mp4');
    const database = path.join(root, 'download-state.sqlite');
    fs.mkdirSync(directory);
    let state;
    t.after(() => { state?.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const child = spawnSync(process.execPath, ['-e', `
      const { writeFileSync } = require('node:fs');
      const { openDownloadState } = require(process.argv[1]);
      const { publishDownloadFile } = require(process.argv[2]);
      const [database, source, destination, point] = process.argv.slice(3);
      const state = openDownloadState(database);
      const task = { id: 'episode', status: 'downloading', savePath: destination };
      state.tasks.update([task]);
      const kill = () => process.kill(process.pid, 'SIGKILL');
      writeFileSync(source, Buffer.alloc(point === 'writing' ? 150000 : 400000, 42));
      if (point === 'writing') kill();
      else publishDownloadFile(source, destination, '720p', publication => {
        state.tasks.update([{ ...task, publication }]);
      }, () => { if (point === 'before-link') kill(); }).then(kill).catch(error => {
        console.error(error);
        process.exitCode = 2;
      });
    `, require.resolve('./download-state'), require.resolve('./download-publication'), database, source, destination, point],
    { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(child.status, 2, child.stderr);
    assert.ok(child.signal || child.status !== 0, child.stderr);
    state = openDownloadState(database);
    const task = state.tasks.read()[0];
    assert.equal(task.status, 'downloading');
    assert.equal(fs.existsSync(destination), point === 'after-link');
    if (point === 'writing') {
      assert.equal(task.publication, undefined);
      assert.equal(await recoverDownloadPublication(destination, task.publication), null);
      return;
    }
    if (point === 'before-link') {
      fs.writeFileSync(destination, Buffer.alloc(150000, 42));
      await assert.rejects(recoverDownloadPublication(destination, task.publication), /校验记录不匹配/);
      assert.equal(fs.statSync(destination).size, 150000);
      fs.unlinkSync(destination);
    }
    const verified = await recoverDownloadPublication(destination, task.publication);
    assert.equal(verified.actualQuality, '720p');
    fs.unlinkSync(source);
    assert.deepEqual(fs.readFileSync(destination), Buffer.alloc(400000, 42));
    assert.equal((await recoverDownloadPublication(destination, task.publication)).identity.size, '400000');
  });
}
