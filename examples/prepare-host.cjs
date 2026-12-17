'use strict';

// Run once from an interactive terminal. Never modify the daily profile or
// programmatically grant hook trust. The operator reviews the installed scripts.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { stage } = require('../scripts/package.cjs');

const [, , cli, root] = process.argv;
assert.ok(cli && root && path.isAbsolute(cli) && path.isAbsolute(root) && fs.statSync(cli).isFile());
assert.ok(process.stdin.isTTY && process.stdout.isTTY, 'Run from an interactive terminal for /hooks review');
fs.mkdirSync(root, { mode: 0o700 });
const home = path.join(root, 'home');
const cwd = path.join(root, 'sandbox');
const market = path.join(root, 'market');
for (const dir of [home, cwd]) fs.mkdirSync(dir);
const compact = process.argv.includes('--with-compact');
const marketplace = stage(market, true, { compact });
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENAI|CODEX)_|API_KEY|AUTH_TOKEN/i.test(key)) delete env[key];
Object.assign(env, { CODEX_HOME: home, HOME: home, USERPROFILE: home,
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' });
fs.writeFileSync(path.join(home, 'config.toml'), [
  'model_provider = "lingcheck"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
  '[model_providers.lingcheck]', 'name = "LingMemory local test"', 'base_url = "http://127.0.0.1:1/v1"',
  'wire_api = "responses"', 'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0', ''
].join('\n'));

function codex(...args) {
  const r = spawnSync(cli, args, { cwd, env, stdio: 'inherit' });
  assert.equal(r.status, 0, 'Codex did not exit normally');
}

codex('plugin', 'marketplace', 'add', market);
codex('plugin', 'add', 'lingmemory@' + marketplace);
console.log(`请在测试终端使用 /hooks 审阅灵忆的 ${compact ? 6 : 5} 个钩子，完成后 /quit。无需登录或发送消息。`);
codex('--no-daemon', '--no-alt-screen', '-s', 'read-only');
const parent = path.join(home, 'plugins/data/agent-plugins');
const entries = fs.readdirSync(parent);
assert.equal(entries.length, 1);
fs.writeFileSync(path.join(parent, entries[0], 'settings.json'), JSON.stringify({
  enabled: true, tools: true, identity: 'fiction', timeZone: 'Asia/Shanghai',
  ...(compact && { shortTermBuffer: { enabled: true, injectRecent: true, saveReply: true, recoverAfterCompact: true } })
}), { flag: 'wx' });
console.log('测试库准备完成。目录', root);
