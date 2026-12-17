'use strict';

const { parseArgs } = require('node:util');
const {
  list, remove, snapshot, addEpisode, summary, formatSummary,
  inspectBuffer, pauseBuffer, resumeBuffer, clearBuffer, revokeBuffer, reauthorizeBuffer, purgeBuffer, deleteBufferSegment,
  secretStatus, importSecretFile, removeSecret,
  cloudDisclosure, cloudBudgetStatus, authorizeCloudBudget, pauseCloudBudget, resumeCloudBudget, inspectCloudEvents
} = require('../src/management.cjs');
const path = require('node:path');

function main(args) {
  const [command, ...flags] = args;
  const options = {
    list: ['project', 'find'], forget: ['project', 'slot', 'revision'], backup: ['to'], add: ['title', 'value'],
    summary: ['project'],
    'buffer-status': [], 'buffer-pause': [], 'buffer-resume': [], 'buffer-clear': [],
    'buffer-purge': [], 'buffer-revoke': [], 'buffer-reauthorize': [], 'buffer-delete': ['segment'],
    'secret-status': ['provider'], 'secret-import-file': ['provider', 'file'], 'secret-delete': ['provider'],
    'cloud-disclosure': [], 'cloud-budget': [], 'cloud-authorize': ['daily', 'monthly'],
    'cloud-pause': [], 'cloud-resume': [], 'cloud-events': []
  };
  if (!Object.hasOwn(options, command)) {
    throw new Error('用法：node scripts/manage.cjs list|summary|forget|backup|add|buffer-*|secret-*|cloud-* --data 绝对路径 --identity 身份');
  }
  const fields = ['data', 'identity', ...options[command]];
  const parsed = parseArgs({
    args: flags,
    options: {
      ...Object.fromEntries(fields.map(f => [f, { type: 'string' }])),
      ...(command === 'summary' ? { text: { type: 'boolean' } } : {}),
      ...(command === 'secret-import-file' ? { 'delete-source': { type: 'boolean' } } : {})
    }
  });
  const { values } = parsed;
  const requiresIdentity = !['secret-status', 'secret-import-file', 'secret-delete', 'cloud-budget', 'cloud-authorize', 'cloud-pause', 'cloud-resume'].includes(command);
  if (!values.data || !path.isAbsolute(values.data) || (requiresIdentity && !values.identity)) {
    throw new Error('请指定 --data 绝对路径' + (requiresIdentity ? '和 --identity' : ''));
  }
  const config = { directory: values.data, identity: values.identity || 'default' };
  const cwd = values.project;
  if (command === 'list') return list(config, { cwd, find: values.find });
  if (command === 'summary') {
    const report = summary(config, { cwd });
    return values.text ? formatSummary(report) : report;
  }
  if (command === 'add') return addEpisode(config, values);
  if (command === 'backup') {
    if (!values.to) throw new Error('请指定 --to 备份父目录');
    return snapshot(config, values.to);
  }
  if (command === 'buffer-status') return inspectBuffer(config);
  if (command === 'buffer-pause') return pauseBuffer(config);
  if (command === 'buffer-resume') return resumeBuffer(config);
  if (command === 'buffer-clear') return clearBuffer(config);
  if (command === 'buffer-purge') return purgeBuffer(config);
  if (command === 'buffer-revoke') return revokeBuffer(config);
  if (command === 'buffer-reauthorize') return reauthorizeBuffer(config);
  if (command === 'buffer-delete') return { deleted: deleteBufferSegment(config, Number(values.segment)) };
  if (command === 'secret-status') return secretStatus(config, values.provider || 'deepseek');
  if (command === 'secret-import-file') {
    if (!values.file || !path.isAbsolute(values.file)) throw new Error('请指定 --file 绝对路径');
    return importSecretFile(config, {
      provider: values.provider || 'deepseek',
      file: values.file,
      deleteSource: values['delete-source'] === true
    });
  }
  if (command === 'secret-delete') return removeSecret(config, values.provider || 'deepseek');
  if (command === 'cloud-disclosure') return cloudDisclosure(config);
  if (command === 'cloud-budget') return cloudBudgetStatus(config);
  if (command === 'cloud-authorize') {
    return authorizeCloudBudget(config, {
      ...(values.daily !== undefined ? { dailyLimitCny: Number(values.daily) } : {}),
      ...(values.monthly !== undefined ? { monthlyLimitCny: Number(values.monthly) } : {})
    });
  }
  if (command === 'cloud-pause') return pauseCloudBudget(config);
  if (command === 'cloud-resume') return resumeCloudBudget(config);
  if (command === 'cloud-events') return inspectCloudEvents(config);
  const deleted = remove(config, { slot: values.slot, revision: Number(values.revision), cwd });
  if (!deleted) throw new Error('位置或版本已变化，未删除。请重新查看。');
  return { deleted };
}

if (require.main === module) {
  try {
    const output = main(process.argv.slice(2));
    console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { main };
