'use strict';

// P4 isolated fictional-sample DeepSeek live acceptance script.
// - Defaults to dry-run (prints disclosure & exact sanitized outbound payload; ZERO network calls).
// - Only makes ONE real DeepSeek official API call when explicitly invoked with --live-confirmed.
// - Strictly uses a disposable temp database with 100% fictional data; never touches formal DBs.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { handle, lookup } = require('../src/index.cjs');
const budget = require('../src/budget.cjs');
const reviewer = require('../src/reviewer.cjs');

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'secrets-dir': { type: 'string' },
      'live-confirmed': { type: 'boolean' },
      model: { type: 'string' }
    }
  });
  const secretsDir = values['secrets-dir'] || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'LingMemory') : '');
  if (!secretsDir || !path.isAbsolute(secretsDir)) {
    throw new Error('请通过 --secrets-dir 指定含加密密钥的绝对目录');
  }
  const live = values['live-confirmed'] === true;
  const model = values.model || 'deepseek-chat';

  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'ling-p4-live-'));
  try {
    const cwd = path.join(tmp.path, 'sandbox');
    fs.mkdirSync(cwd, { recursive: true });
    let now = Date.now();
    const cfg = {
      enabled: true,
      directory: tmp.path,
      identity: 'fiction-p4',
      tools: true,
      initiative: true,
      daily: true,
      scenes: true,
      consolidation: true,
      association: true,
      time: false,
      timeZone: 'Asia/Shanghai',
      shortTermBuffer: { enabled: true, cloudReviewAuthorized: true },
      cloudReview: {
        enabled: true,
        provider: 'deepseek',
        model,
        identityConsent: true,
        termsReviewed: true,
        secretsDirectory: secretsDir,
        budgetDirectory: tmp.path,
        maxInputTokens: 4000,
        maxOutputTokens: 800
      },
      now: () => now
    };

    const disclosure = reviewer.buildDisclosure(cfg);
    if (!live) {
      console.log(JSON.stringify({
        mode: 'dry_run_zero_network',
        note: '当前为预演模式，未发起任何网络请求。确认条款、计费与预算后可传 --live-confirmed 执行单次虚构样本验收。',
        disclosure
      }, null, 2));
      return;
    }

    // Authorize a tiny disposable test budget (¥0.05) strictly inside this temp dir.
    budget.configurePolicy(tmp.path, {
      authorized: true,
      dailyLimitCny: 0.05,
      monthlyLimitCny: 0.10,
      maxLightPerDay: 2,
      maxDeepPerDay: 1
    }, { now: () => now });

    // Seed purely fictional sample turns in the disposable temp DB.
    const ids1 = { session: 's-fiction', turn: '1', cwd };
    handle(cfg, { ...ids1, type: 'submit', text: '今天傍晚我们沿着溪边放了一只名叫星帆的白色纸船，还约定下次去看风车。' });
    handle(cfg, { ...ids1, type: 'finish', answered: true });

    const ids2 = { session: 's-fiction', turn: '2', cwd };
    handle(cfg, { ...ids2, type: 'submit', text: '哈哈开玩笑的，假如纸船能一路飘去月球一定很搞笑。' });
    handle(cfg, { ...ids2, type: 'finish', answered: true });

    now += 50 * 60 * 1000;
    let rawUsage = null;
    const res = await reviewer.runCloudCheck(cfg, {
      afterResponseHook: ({ response }) => { rawUsage = response?.usage || null; }
    });
    const events = reviewer.inspectReviewedEvents(cfg);
    const catalog = lookup(cfg, { mode: 'catalog', category: 'episode' });
    const clueHit = events.events[0]
      ? lookup(cfg, { mode: 'clue', category: 'episode', query: events.events[0].title })
      : null;
    const spend = budget.inspectBudget(tmp.path, { now: () => now }).spend;

    console.log(JSON.stringify({
      mode: 'live_fictional_acceptance',
      model,
      usage: rawUsage,
      executed: res.executed,
      promotedEvents: events.events.map(e => ({
        eventId: e.event_id,
        category: e.category,
        subcategory: e.subcategory,
        title: e.title,
        summary: e.summary,
        sourceType: e.source_type,
        evidenceTurnIds: e.evidence_turn_ids
      })),
      catalogEntries: catalog.entries,
      clueLookupMatched: Boolean(clueHit?.items?.length),
      spend
    }, null, 2));
  } finally {
    tmp.remove();
  }
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
