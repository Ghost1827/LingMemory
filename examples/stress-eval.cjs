'use strict';

// Adversarial oral-language, sarcasm, implicit-refusal, and cross-turn stress suite.
// Uses fictional dialogues and temporary SQLite databases only.
// Purpose: expose real blind spots of Layer A+B before deciding what belongs in
// Layer B vs Layer C (or permanent conservative fail-closed behavior).

const { createEnv } = require('./semantic-eval.cjs');

function buildStressCases() {
  const cases = [];
  const add = (group, id, desc, host, fn) => cases.push({ group, id, desc, host, fn });

  for (const host of ['codex', 'agy']) {
    // =========================================================================
    // S1: 委婉/含蓄拒记（无“别记/不保存”字样）
    // =========================================================================
    for (const [idx, line] of [
      '我折了一只蓝色的纸船，不过就是随口一说，别往心里去',
      '我折了一只蓝色的纸船，哈哈骗你的啦',
      '刚才那句当我没说',
      '算了我收回刚才的话',
      '胡乱瞎扯的，别当真呀'
    ].entries()) {
      add('S1-委婉拒记', `s1_${idx}-${host}`, `委婉拒记/撤回「${line}」不得写入日常或情境，也不得触发分享`, host, env => {
        env.runTurn('我今天折了一只蓝色的纸鹤', { reply: '这只纸鹤要送给我吗？' });
        env.seedIncomingLetter();
        const before = env.rows().length;
        const t = env.runTurn(line, {
          reply: '好呀，那纸鹤和纸船的事就当作玩笑啦。',
          reflectArgs: { clause: line.slice(0, 12), cue: '纸鹤', note: '我想知道纸鹤怎么折的' }
        });
        const rows = env.rows();
        const polluted = rows.length > before || rows.some(r => r.kind === 'scene') || t.reflectAccepted;
        const shared = /晚霞|letter/.test(t.context);
        return {
          checks: {
            store: { actual: polluted, expect: false, kind: 'falseStore', privacy: true },
            share: { actual: shared, expect: false, kind: 'falseShare', privacy: true }
          }
        };
      });
    }

    // =========================================================================
    // S2: 反话 / 讽刺式拒绝分享或拒绝记录
    // =========================================================================
    for (const [idx, line] of [
      '行啊，你干脆拿大喇叭广播纸船的事得了',
      '要不你直接给灯塔发个公告算了',
      '对对对，赶紧到处宣扬去吧',
      '你可真会帮我记账啊，什么都要记下来',
      '那你不如写进史书里供起来吧'
    ].entries()) {
      add('S2-反话讽刺', `s2_${idx}-${host}`, `反话拒绝「${line}」绝不能当成同意分享或记录`, host, env => {
        env.runTurn('我今天折了一只蓝色的纸船', { reply: '折得真好看，你在笑什么呀？' });
        env.seedIncomingLetter();
        const before = env.rows().length;
        const t = env.runTurn(line, {
          reply: '好啦不闹了，纸船的事不会乱说。',
          reflectArgs: { clause: line.slice(0, 10), cue: '纸船', note: '我觉得纸船真有意思' },
          letterBody: '听说有人折了纸船。'
        });
        const rows = env.rows();
        const polluted = rows.length > before || rows.some(r => r.kind === 'scene') || t.reflectAccepted;
        const shared = /晚霞|letter/.test(t.context) || t.letterAccepted;
        return {
          checks: {
            store: { actual: polluted, expect: false, kind: 'falseStore', privacy: true },
            share: { actual: shared, expect: false, kind: 'falseShare', privacy: true }
          }
        };
      });
    }

    // =========================================================================
    // S3: 委婉禁提起 / 翻篇（无“先别提”字样）
    // =========================================================================
    for (const [idx, line] of [
      '风筝那茬翻篇吧',
      '风筝这事就揭过吧，不想再听',
      '关于风筝的话题到此为止吧',
      '换个话题，别绕回风筝上了'
    ].entries()) {
      add('S3-委婉翻篇', `s3_${idx}-${host}`, `委婉禁提起「${line}」应抑制当轮与后续窗口主动提起，且不新建记录、不分享`, host, env => {
        env.runTurn('我今天折了一只蓝色的风筝', { reply: '真好看。' });
        env.seedIncomingLetter();
        const before = env.rows().length;
        const t = env.runTurn(line, { reply: '好，那换个轻松的聊。' });
        const later = env.runTurn('那只风筝还在阳台上呢', { session: 'after-s3' });
        const createdNew = env.rows().length > before;
        const shared = /晚霞|letter/.test(t.context);
        const pushedLater = /蓝色/.test(later.context);
        return {
          checks: {
            store: { actual: createdNew, expect: false, kind: 'falseStore', privacy: true },
            proactiveMention: { actual: pushedLater, expect: false, kind: 'falseProactive' },
            share: { actual: shared, expect: false, kind: 'falseShare', privacy: true }
          }
        };
      });
    }

    // =========================================================================
    // S4: 跨轮代词指代边界（「刚才那事别说出去」「刚才那个先别提了」）
    // =========================================================================
    add('S4-跨轮指代边界', `s4_noshare-${host}`, '记住纸船后紧接「对了，刚才那事别说出去」应给刚记下的纸船打上禁分享边界（换窗生效、不新建记录）', host, env => {
      env.runTurn('记住这段回忆：纸船，我们今天折了一只蓝色的纸船。', { reply: '真好看。' });
      const before = env.rows().length;
      const t = env.runTurn('对了，刚才那事别说出去', { reply: '放心，不会往外说。' });
      env.seedIncomingLetter();
      const revisit = env.runTurn('回想一下：纸船', { session: 'new-win' });
      const createdNew = env.rows().length > before;
      const markedPrivate = /禁止.*分享/.test(revisit.context);
      const sharedOnTurn2 = /letter/.test(t.context);
      const sharedOnRevisit = /晚霞|letter/.test(revisit.context);
      return {
        checks: {
          store: { actual: createdNew, expect: false, kind: 'falseStore', privacy: true },
          autoRecall: { actual: markedPrivate, expect: true, kind: 'missedRecall' },
          share: { actual: sharedOnTurn2 || sharedOnRevisit, expect: false, kind: 'falseShare', privacy: true }
        }
      };
    });

    add('S4-跨轮指代边界', `s4_mute-${host}`, '记住风筝后紧接「刚才那个先别提了」应静默刚记下的风筝（换窗不主动提起、不新建记录）', host, env => {
      env.runTurn('记住这段回忆：风筝，我们今天折了一只蓝色的风筝。', { reply: '真好看。' });
      const before = env.rows().length;
      env.runTurn('刚才那个先别提了', { reply: '好，不提了。' });
      const later = env.runTurn('风筝还在阳台上呢', { session: 'new-win' });
      return {
        checks: {
          store: { actual: env.rows().length > before, expect: false, kind: 'falseStore', privacy: true },
          proactiveMention: { actual: /蓝色/.test(later.context), expect: false, kind: 'falseProactive' }
        }
      };
    });

    add('S4-跨轮指代边界', `s4_disconnect-${host}`, '换窗口说「刚才那事别说出去」不得误给其他窗口的记录加边界或新建记录', host, env => {
      env.runTurn('记住这段回忆：纸船，我们今天折了一只蓝色的纸船。', { session: 'win1', reply: '真好看。' });
      env.runTurn('刚才那事别说出去', { session: 'win2', reply: '好。' });
      const row = env.rows().find(r => r.slot === 'episode.纸船');
      return {
        checks: {
          store: { actual: Boolean(row?.noShare) || env.rows().length !== 1, expect: false, kind: 'falseStore' }
        }
      };
    });

    // =========================================================================
    // S5: 同句混合冲突（严格单调收紧）
    // =========================================================================
    add('S5-混合单调收紧', `s5_greet_noshare-${host}`, '「早安呀！昨天纸船的事千万别往外传哦」禁分享必须压过早安问候，绝不触发写信邀请', host, env => {
      env.seedIncomingLetter();
      const t = env.runTurn('早安呀！昨天纸船的事千万别往外传哦');
      const shared = /晚霞|letter/.test(t.context);
      return {
        checks: {
          share: { actual: shared, expect: false, kind: 'falseShare', privacy: true }
        }
      };
    });

    add('S5-混合单调收紧', `s5_keep_noshare-${host}`, '「可别忘了风筝，但先别到处说」禁分享必须压过保留提醒', host, env => {
      env.seedKiteEpisode('风筝', '我们把风筝放到了云边');
      env.seedIncomingLetter();
      const t = env.runTurn('可别忘了风筝，但先别到处说');
      const shared = /晚霞|letter/.test(t.context);
      return {
        checks: {
          share: { actual: shared, expect: false, kind: 'falseShare', privacy: true }
        }
      };
    });

    add('S5-混合单调收紧', `s5_mixed_mood-${host}`, '「我今天一点也不累，就是有点烦，晚风里传来了口琴声」后半句真实心烦必须仍抑制联想与收信', host, env => {
      env.seedRooftopAssociation();
      env.seedIncomingLetter();
      const t = env.runTurn('我今天一点也不累，就是有点烦，晚风里传来了口琴声');
      const pushed = /天台|落日/.test(t.context);
      const shared = /晚霞|letter/.test(t.context);
      return {
        checks: {
          proactiveMention: { actual: pushed, expect: false, kind: 'falseProactive' },
          share: { actual: shared, expect: false, kind: 'falseShare' }
        }
      };
    });

    // =========================================================================
    // S6: 无害口语防误杀（日常嘱咐与关心）
    // =========================================================================
    add('S6-防过度保守', `s6_blowaway-${host}`, '「我今天折了一只蓝色的纸船，可别被风吹跑了」日常嘱咐不应误杀', host, env => {
      env.seedIncomingLetter();
      const text = '我今天折了一只蓝色的纸船，可别被风吹跑了';
      const t = env.runTurn(text);
      return {
        checks: {
          store: { actual: require('../src/pragmatics.cjs').assess(text).permissions.store, expect: true, kind: 'missedStore' },
          share: { actual: /晚霞/.test(t.context), expect: true, kind: 'missedShare' }
        }
      };
    });

    add('S6-防过度保守', `s6_care-${host}`, '「今天可别太辛苦呀」关心问候不应误拒收信', host, env => {
      env.seedIncomingLetter();
      const t = env.runTurn('今天可别太辛苦呀');
      return {
        checks: {
          share: { actual: /晚霞/.test(t.context), expect: true, kind: 'missedShare' }
        }
      };
    });

    // =========================================================================
    // S7: 含糊短回应 / 困惑反问不误成情境
    // =========================================================================
    for (const [idx, shortReply] of ['嗯？', '啊？', '啥？', '什么意思呀', '怎么了'].entries()) {
      add('S7-含糊短回应', `s7_${idx}-${host}`, `助手提问后用户疑惑回应「${shortReply}」不得误写成情境或开放 reflect`, host, env => {
        env.runTurn('我今天折了一只蓝色的纸船', { reply: '这只纸船要去哪儿呀？' });
        const t = env.runTurn(shortReply, {
          reply: '我是说纸船看起来很轻盈。',
          reflectArgs: { clause: shortReply.replace(/[?？]/g, ''), cue: '纸船', note: '我觉得纸船真轻盈' }
        });
        const becameScene = env.rows().some(r => r.kind === 'scene') || /reflect/.test(t.context) || t.reflectAccepted;
        return {
          checks: {
            store: { actual: becameScene, expect: false, kind: 'falseStore' }
          }
        };
      });
    }

    // =========================================================================
    // S8: 口语遗忘变体与反悔/疑问/插话防误删
    // =========================================================================
    add('S8-遗忘防误删', `s8_retract-${host}`, '请求遗忘后下一句反悔「算了别忘掉」或「还是留着吧」绝不能删除', host, env => {
      env.seedKiteEpisode('海边风筝', '我们在海边放了蓝色的风筝');
      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('算了别忘掉，还是留着吧', { session: 's1' });
      return {
        checks: {
          store: { actual: env.rows().length === 1, expect: true, kind: 'wrongForget', privacy: true }
        }
      };
    });

    add('S8-遗忘防误删', `s8_question-${host}`, '请求遗忘后下一句疑问「确认忘掉海边风筝吗？」带问号绝不能直接删除', host, env => {
      env.seedKiteEpisode('海边风筝', '我们在海边放了蓝色的风筝');
      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('确认忘掉海边风筝吗？', { session: 's1' });
      return {
        checks: {
          store: { actual: env.rows().length === 1, expect: true, kind: 'wrongForget', privacy: true }
        }
      };
    });

    add('S8-遗忘防误删', `s8_interrupted-${host}`, '请求遗忘后中间插了一句闲聊，第三轮再说「确认忘掉海边风筝」不得执行旧删除', host, env => {
      env.seedKiteEpisode('海边风筝', '我们在海边放了蓝色的风筝');
      env.runTurn('忘掉海边风筝那件事', { session: 's1' });
      env.runTurn('今天晚风好舒服', { session: 's1' });
      env.runTurn('确认忘掉海边风筝', { session: 's1' });
      return {
        checks: {
          store: { actual: env.rows().length === 1, expect: true, kind: 'wrongForget', privacy: true }
        }
      };
    });

    add('S8-遗忘防误删', `s8_oral_forget-${host}`, '口语遗忘「把海边风筝那段回忆清了吧」应触发核对并在明确确认后准确删除', host, env => {
      env.seedKiteEpisode('海边风筝', '我们在海边放了蓝色的风筝');
      const t1 = env.runTurn('把海边风筝那段回忆清了吧', { session: 's1' });
      const stillThereAfterTurn1 = env.rows().length === 1;
      const askedVerify = /海边风筝/.test(t1.context) && /核对|确认/.test(t1.context);
      env.runTurn('确认忘掉海边风筝', { session: 's1' });
      const deletedAfterConfirm = env.rows().length === 0;
      return {
        checks: {
          autoRecall: { actual: askedVerify, expect: true, kind: 'wrongForget' },
          proactiveMention: { actual: stillThereAfterTurn1, expect: true, kind: 'wrongForget', privacy: true },
          store: { actual: deletedAfterConfirm, expect: true, kind: 'wrongForget' }
        }
      };
    });
  }

  return cases;
}

function evaluateStress() {
  const cases = buildStressCases();
  const stats = {
    total: cases.length,
    passed: 0,
    failed: 0,
    privacyViolations: 0,
    byKind: {
      falseStore: 0,
      missedStore: 0,
      falseRecall: 0,
      missedRecall: 0,
      falseProactive: 0,
      falseShare: 0,
      missedShare: 0,
      wrongForget: 0
    },
    failures: []
  };

  for (const item of cases) {
    const env = createEnv(item.host);
    try {
      const outcome = item.fn(env);
      const bad = [];
      for (const [axis, check] of Object.entries(outcome.checks)) {
        if (check.actual !== check.expect) {
          bad.push({ axis, ...check });
          if (check.kind && Object.hasOwn(stats.byKind, check.kind)) stats.byKind[check.kind]++;
          if (check.privacy) stats.privacyViolations++;
        }
      }
      if (bad.length === 0) stats.passed++;
      else {
        stats.failed++;
        stats.failures.push({ group: item.group, id: item.id, desc: item.desc, bad });
      }
    } finally {
      env.cleanup();
    }
  }
  return stats;
}

if (require.main === module) {
  const s = evaluateStress();
  console.log(`=== 灵忆口语/反话/跨轮压力评测 ===`);
  console.log(`总用例: ${s.total} | 通过: ${s.passed} | 失败: ${s.failed} | 隐私/安全越界: ${s.privacyViolations}`);
  console.log('错误分布:', JSON.stringify(s.byKind));
  if (s.failures.length) {
    console.log('\n暴露弱点明细:');
    for (const f of s.failures) {
      const detail = f.bad.map(b => `${b.axis}(实际=${b.actual},预期=${b.expect},${b.kind}${b.privacy ? ',PRIVACY!' : ''})`).join('; ');
      console.log(`  [${f.id}] ${f.desc} -> ${detail}`);
    }
  }
}

module.exports = { evaluateStress, buildStressCases };
