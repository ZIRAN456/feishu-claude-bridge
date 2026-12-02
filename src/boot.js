// Boot guard: if bridge.js is broken (syntax error or missing), restore bridge.js.good and start that.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const DIR = __dirname;
const MAIN = path.join(DIR, 'bridge.js');
const GOOD = path.join(DIR, 'bridge.js.good');
const ENV = [path.join(DIR, '.env'), path.join(DIR, '..', '.env')].find((p) => fs.existsSync(p)) || path.join(DIR, '..', '.env');
const ENV_GOOD = [path.join(DIR, '.env.good'), path.join(DIR, '..', '.env.good')].find((p) => fs.existsSync(p)) || path.join(DIR, '..', '.env.good');

function log(line) {
  try {
    fs.appendFileSync(path.join(DIR, 'bridge.log'), `${line}\n`);
  } catch (e) { /* ignore */ }
  console.log(line);
}

function restore(from, to, label) {
  if (!fs.existsSync(from)) return false;
  fs.copyFileSync(from, to);
  log(`[boot] ${label} 已从备份还原`);
  return true;
}

if (!fs.existsSync(ENV)) restore(ENV_GOOD, ENV, '.env');
if (!fs.existsSync(MAIN)) {
  if (!restore(GOOD, MAIN, 'bridge.js')) {
    console.error('[boot] bridge.js 与备份都不存在，无法启动');
    process.exit(1);
  }
} else {
  try {
    cp.execFileSync(process.execPath, ['--check', MAIN], { stdio: 'ignore', timeout: 10000 });
  } catch (e) {
    log('[boot] bridge.js 语法检查失败，改用备份');
    if (!restore(GOOD, MAIN, 'bridge.js')) process.exit(1);
  }
}

require(MAIN);
