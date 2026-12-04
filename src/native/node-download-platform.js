// SPDX-License-Identifier: GPL-3.0-only
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

function createNodeDownloadPlatform() {
  const paths = new Map([
    ['appData', process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')],
    ['temp', os.tmpdir()],
  ]);
  let lock;
  const app = Object.assign(new EventEmitter(), {
    getPath: name => paths.get(name),
    setPath: (name, directory) => paths.set(name, directory),
    requestSingleInstanceLock() {
      lock = new DatabaseSync(path.join(paths.get('userData'), 'service-lock.sqlite'));
      try {
        lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
        return true;
      } catch (error) {
        lock.close();
        lock = null;
        if (error.errcode === 5 || error.errcode === 6) return false;
        throw error;
      }
    },
    quit() {
      let prevented = false;
      app.emit('before-quit', { preventDefault() { prevented = true; } });
      if (!prevented) app.exit(0);
    },
    releaseSingleInstanceLock() {
      lock?.close();
      lock = null;
    },
    exit(code) {
      app.releaseSingleInstanceLock();
      process.exit(code);
    },
  });
  return { app };
}

module.exports = { createNodeDownloadPlatform };
