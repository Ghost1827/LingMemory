'use strict';

// One-shot local scheduler check & optional Windows Task Scheduler CLI.
// - Reads optional per-identity review-config.json (strictly separate from daily settings.json).
// - Cloud review defaults strictly OFF: makes ZERO network calls unless review-config.json
//   explicitly enables shortTermBuffer + cloudReviewAuthorized + cloudReview + identityConsent
//   + termsReviewed AND the shared local budget ledger is explicitly authorized.
// - Safe for isolated testing with --dry-run and injectable deps.

const { parseArgs } = require('node:util');
const path = require('node:path');
const scheduler = require('../src/scheduler.cjs');
const reviewer = require('../src/reviewer.cjs');

async function main(args, deps = {}) {
  const [command, ...flags] = args;
  const commands = new Set(['check', 'status', 'config-status', 'task-install', 'task-status', 'task-pause', 'task-uninstall']);
  if (!commands.has(command)) {
    throw new Error('用法：node scripts/schedule.cjs check|status|config-status|task-install|task-status|task-pause|task-uninstall --data 绝对路径 --identity 身份');
  }
  const { values } = parseArgs({
    args: flags,
    options: {
      data: { type: 'string' },
      identity: { type: 'string' },
      config: { type: 'string' },
      trigger: { type: 'string' },
      interval: { type: 'string' },
      'max-batches': { type: 'string' },
      'dry-run': { type: 'boolean' }
    }
  });
  if (!values.data || !path.isAbsolute(values.data) || !values.identity) {
    throw new Error('请指定 --data 绝对路径和 --identity');
  }
  if (values.config && !path.isAbsolute(values.config)) {
    throw new Error('请指定绝对路径 --config');
  }

  const loaded = scheduler.loadReviewConfig(values.data, values.identity, { configPath: values.config });
  const config = {
    ...loaded.config,
    ...(deps.secretBackend ? {
      cloudReview: { ...loaded.config.cloudReview, secretBackend: deps.secretBackend }
    } : {}),
    ...(deps.fetchImpl ? {
      cloudReview: {
        ...loaded.config.cloudReview,
        ...(deps.secretBackend ? { secretBackend: deps.secretBackend } : {}),
        fetchImpl: deps.fetchImpl
      }
    } : {}),
    ...(deps.now ? { now: deps.now } : {})
  };
  const dryRun = values['dry-run'] === true;
  const maxBatches = values['max-batches'] ? Number(values['max-batches']) : config.scheduler?.maxBatches;

  if (command === 'config-status') {
    return {
      exists: loaded.exists,
      path: loaded.path,
      cloudEnabled: reviewer.isCloudReviewEnabled(config),
      shortTermBufferEnabled: Boolean(config.shortTermBuffer?.enabled),
      cloudReview: {
        enabled: Boolean(config.cloudReview?.enabled),
        provider: config.cloudReview?.provider || 'deepseek',
        model: config.cloudReview?.model || 'deepseek-chat',
        identityConsent: Boolean(config.cloudReview?.identityConsent),
        termsReviewed: Boolean(config.cloudReview?.termsReviewed)
      }
    };
  }

  if (command === 'check') {
    // Injectable local/mock reviewer takes precedence for unit tests.
    if (typeof deps.reviewer === 'function') {
      const localCfg = { ...config, shortTermBuffer: { ...config.shortTermBuffer, enabled: true } };
      const out = await scheduler.runCheck(localCfg, {
        trigger: values.trigger || 'poll',
        reviewer: deps.reviewer,
        maxBatches
      });
      return { ...out, cloudReviewMode: 'injected_reviewer', networkUsed: false };
    }

    // Cloud review path ONLY when explicitly enabled in per-identity review-config.json.
    if (config.cloudReview?.enabled === true) {
      if (!reviewer.isCloudReviewEnabled(config)) {
        const driver = reviewer.createCloudReviewDriver(config);
        return {
          action: 'skipped',
          reason: driver.reason,
          cloudReviewMode: 'blocked',
          networkUsed: false,
          executed: []
        };
      }
      const out = await reviewer.runCloudCheck(config, {
        trigger: values.trigger || 'poll',
        provider: deps.provider,
        beforeSendHook: deps.beforeSendHook,
        afterResponseHook: deps.afterResponseHook,
        maxBatches
      });
      return {
        ...out,
        cloudReviewMode: 'cloud_enabled',
        networkUsed: Boolean(out.executed?.some(e => e.status === 'succeeded' || e.status === 'uncertain_remote'))
      };
    }

    // Default OFF: strictly local segmentation/housekeeping with ZERO network calls.
    const out = await scheduler.runCheck(config, {
      trigger: values.trigger || 'poll',
      reviewer: null,
      maxBatches
    });
    return { ...out, cloudReviewMode: 'disabled', networkUsed: false };
  }

  if (command === 'status') return scheduler.inspectScheduler(config);
  if (command === 'task-install') {
    return scheduler.installTask(config, {
      intervalMinutes: values.interval ? Number(values.interval) : 5,
      configPath: values.config,
      dryRun,
      runner: deps.runner
    });
  }
  if (command === 'task-status') return scheduler.taskStatus(config, { dryRun, runner: deps.runner });
  if (command === 'task-pause') return scheduler.pauseTask(config, { dryRun, runner: deps.runner });
  return scheduler.uninstallTask(config, { dryRun, runner: deps.runner });
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    out => console.log(JSON.stringify(out, null, 2)),
    err => { console.error(err.message); process.exitCode = 1; }
  );
}

module.exports = { main };
