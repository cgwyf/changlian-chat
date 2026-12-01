'use strict';
/**
 * Changlian server background launcher.
 * Runs the server hidden (no black window), writes logs, avoids duplicate start.
 */
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const here = __dirname;
const nodeExe = path.join(here, 'node', 'node.exe');
const serverJs = path.join(here, 'server.js');
const logDir = path.join(here, 'logs');
const logFile = path.join(logDir, 'server.log');
const port = Number(process.env.PORT || 4000);

if (!fs.existsSync(nodeExe)) { console.error('ERROR: node/node.exe not found'); process.exit(1); }
if (!fs.existsSync(serverJs)) { console.error('ERROR: server.js not found'); process.exit(1); }
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

function launch() {
  const out = fs.openSync(logFile, 'a');
  const child = cp.spawn(nodeExe, [serverJs], {
    cwd: here,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', out, out],
    env: Object.assign({}, process.env)
  });
  child.on('error', (e) => {
    try { fs.writeSync(out, '[FAIL] ' + e.message + '\n'); } catch (_) {}
    console.error('FAIL: ' + e.message);
  });
  child.unref();
  setTimeout(() => { try { fs.closeSync(out); } catch (_) {} }, 500);
  console.log('STARTED pid=' + child.pid + ' (background, no window)');
  console.log('LOG: ' + logFile);
}

let done = false;
const probe = net.connect(port, '127.0.0.1');
probe.setTimeout(1000);
function finish(action) {
  if (done) return;
  done = true;
  try { probe.destroy(); } catch (_) {}
  if (action === 'run') console.log('ALREADY RUNNING on port ' + port);
  else launch();
}
probe.on('connect', () => finish('run'));
probe.on('error', () => finish('start'));
probe.on('timeout', () => finish('start'));
