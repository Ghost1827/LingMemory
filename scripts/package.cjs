'use strict';

const fs = require('node:fs');
const path = require('node:path');
const manifest = require('../plugin.json');
const hooks = require('../hooks/hooks.json');
const core = ['index', 'time', 'pragmatics', 'policy', 'formation', 'moments', 'impressions', 'daily', 'association',
  'recall', 'store', 'diagnostics', 'buffer'];

// Use the same allowlist for local distribution and isolated CLI verification.
// Never include test data, private settings, other marketplace contents or a database.
function stage(root, tools, { compact = false } = {}) {
  const source = path.resolve(__dirname, '..');
  const plugin = path.join(root, 'plugins', manifest.name);
  const meta = path.join(root, '.agents', 'plugins');
  fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
  fs.mkdirSync(meta, { recursive: true });
  const write = (file, obj) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
  const bundle = structuredClone(hooks);
  // The default distribution keeps its existing hook list and trust surface.
  if (compact) {
    bundle.hooks.PostCompact = [{ matcher: '^(manual|auto)$', hooks: [
      { type: 'command', command: 'node "${PLUGIN_ROOT}/src/adapters/codex.cjs" PostCompact', timeout: 3 }
    ] }];
  }
  if (tools) {
    write(path.join(plugin, 'mcp.json'), require('../profiles/tools/mcp.json'));
  } else {
    delete bundle.hooks.PostToolUse;
  }
  write(path.join(plugin, 'hooks/hooks.json'), bundle);
  write(path.join(plugin, 'plugin.json'), manifest);
  for (const file of [...core, ...(tools ? ['adapters/tools'] : []), 'adapters/codex']) {
    const name = 'src/' + file + '.cjs';
    fs.mkdirSync(path.dirname(path.join(plugin, name)), { recursive: true });
    fs.copyFileSync(path.join(source, name), path.join(plugin, name), fs.constants.COPYFILE_EXCL);
  }
  const name = 'lingmemory-' + (tools ? 'tools' : 'lite');
  write(path.join(meta, 'marketplace.json'), {
    name, interface: { displayName: tools ? '灵忆 · 工具版' : '灵忆 · 轻量版' },
    plugins: [{ name: manifest.name, source: { source: 'local', path: './plugins/' + manifest.name },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }]
  });
  return name;
}

function stageAgyMemory(root, destination = root) {
  const plugin = path.resolve(root, 'lingmemory');
  const target = path.resolve(destination, 'lingmemory');
  const executor = process.execPath.replaceAll('\\', '/');
  const hook = path.join(target, 'src/adapters/agy.cjs').replaceAll('\\', '/');
  if (/["$%`!\r\n]/.test(executor + hook)) throw new Error('请换用简单的打包路径');
  fs.mkdirSync(path.join(plugin, 'src/adapters'), { recursive: true });
  for (const module of [...core, 'adapters/tools', 'adapters/agy']) {
    const file = 'src/' + module + '.cjs';
    fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(plugin, file), fs.constants.COPYFILE_EXCL);
  }
  const write = (file, obj) => fs.writeFileSync(path.join(plugin, file), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
  const command = name => ({ type: 'command', command: '"' + executor + '" "' + hook + '" ' + name, timeout: 5 });
  write('plugin.json', { name: 'lingmemory', version: manifest.version, displayName: '灵忆',
    description: '独立个人回忆、主动印象和可选的双向闲聊' });
  write('hooks.json', { lingmemory: {
    PreInvocation: [command('PreInvocation')],
    PostToolUse: [{ matcher: '^(call_mcp_tool|mcp_lingmemory_(lingmemory_)?(recall|reflect))$', hooks: [command('PostToolUse')] }],
    Stop: [command('Stop')]
  } });
  write('mcp_config.json', { mcpServers: { lingmemory: { command: executor, eager: true,
    args: [path.join(target, 'src/adapters/tools.cjs').replaceAll('\\', '/'), '--personal'] } } });
  return plugin;
}

function stageAntigravity(root) {
  const plugin = path.resolve(root, 'lingmemory-postbox');
  fs.mkdirSync(path.join(plugin, 'src/adapters'), { recursive: true });
  for (const file of ['src/postbox.cjs', 'src/adapters/antigravity.cjs']) {
    fs.copyFileSync(path.resolve(__dirname, '..', file), path.join(plugin, file), fs.constants.COPYFILE_EXCL);
  }
  const write = (file, obj) => fs.writeFileSync(path.join(plugin, file), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
  const executable = process.execPath.replaceAll('\\', '/');
  const adapter = path.join(plugin, 'src/adapters/antigravity.cjs').replaceAll('\\', '/');
  if (/["$%`!\r\n]/.test(executable + adapter)) throw new Error('请换用简单的打包路径');
  write('plugin.json', { name: 'lingmemory-postbox', version: manifest.version, displayName: '灵忆 · 纸条',
    description: '仅在新会话收发本机预设纸条' });
  write('hooks.json', { 'lingmemory-postbox': { SessionStart: [
    { type: 'command', command: '"' + executable + '" "' + adapter + '"', timeout: 5 }
  ] } });
  return plugin;
}

if (require.main === module) {
  const dist = path.resolve(__dirname, '..', 'dist');
  fs.mkdirSync(dist, { recursive: true });
  const compact = process.argv.includes('--with-compact');
  const root = fs.mkdtempSync(path.join(dist, manifest.version + (compact ? '-compact-' : '-')));
  for (const profile of ['lite', 'tools']) stage(path.join(root, profile), profile === 'tools', { compact });
  if (process.argv.includes('--with-postbox')) stageAntigravity(path.join(root, 'antigravity'));
  stageAgyMemory(path.join(root, 'antigravity'));
  console.log(root);
}

module.exports = { stage, stageAntigravity, stageAgyMemory };
