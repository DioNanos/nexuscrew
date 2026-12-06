'use strict';
// Per-process TMPDIR guard for direct `node --test tests/<file>.test.js` runs.
// Product code derives its private VL directories from os.tmpdir()
// (lib/fleet/vl-node-runtime.js:57-61): without this guard a direct test run
// inherits the operator's TMPDIR and every VL-qualified process leaves its
// `inst-*` snapshot (~150 MB) and fixture directories there forever.
//
// The guard is require-time only: it creates a fresh temp dir and points
// TMPDIR at it (os.tmpdir() re-reads the environment on every call). Cleanup
// CANNOT use a `process.on('exit')` hook: commands.test.js deliberately emits
// a synthetic `process.emit('exit')` (tests/commands.test.js) and must keep
// running afterwards, so an exit hook would delete the directory under a live
// process. Instead a tiny detached reaper child polls its parent and removes
// the tree only after the parent is really gone (SIGKILL included). The reaper
// receives the path through its environment, never through argv, so probes
// like `pgrep -af <tmpdir>` stay meaningful while it runs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// No-op under tests/run-isolated.js: the runner already gives every worker a
// private TMPDIR (tests/isolated-home.cjs) and nesting another directory here
// makes fixture socket paths long enough to overflow sockaddr_un.sun_path.
const enabled = process.env.NEXUSCREW_TEST_TMPDIR_GUARD !== '0'
  && !process.env.NEXUSCREW_TEST_HOME_ROOT;
let dir = process.env.TMPDIR || os.tmpdir();

if (enabled && process.env.NEXUSCREW_TEST_TMPDIR_GUARD_ACTIVE !== '1') {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-tguard-'));
  process.env.TMPDIR = dir;
  process.env.NEXUSCREW_TEST_TMPDIR_GUARD_ACTIVE = '1';

  const reaper = [
    "const fs=require('node:fs');",
    'const ppid=Number(process.env.NEXUSCREW_TEST_TMPGUARD_PPID);',
    'const dir=process.env.NEXUSCREW_TEST_TMPGUARD_DIR;',
    'const alive=()=>{try{process.kill(ppid,0);return true}catch(e){return e.code==="EPERM"}};',
    'const tick=()=>{if(alive()){setTimeout(tick,100);return;}',
    'try{fs.rmSync(dir,{recursive:true,force:true});}catch(_){}process.exit(0);};',
    'tick();',
  ].join('');
  try {
    const child = spawn(process.execPath, ['-e', reaper], {
      detached: true,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin',
        NEXUSCREW_TEST_TMPGUARD_PPID: String(process.pid),
        NEXUSCREW_TEST_TMPGUARD_DIR: dir,
      },
    });
    child.unref();
  } catch (_) {
    // Last-resort fallback (spawn unavailable): best-effort exit hook. This
    // mode is incompatible with synthetic process.emit('exit') tests.
    process.on('exit', () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best-effort */ }
    });
  }
}

module.exports = { dir, enabled };
