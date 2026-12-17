'use strict';

// Layer A (hard safety invariants) + Layer B (unified local pragmatic pre-classifier).
// Separates hard security vetoes from scope-aware negation, speech acts, and four
// orthogonal permission axes: store, autoRecall, proactiveMention, share.

const SECRETS = /(?:sk|rk|pk|ghp|github_pat|xox[baprs])[-_][a-z0-9_-]{6,}|AKIA[A-Z0-9]{16}|-----BEGIN|bearer\s+|(?:api[-_ ]?key|passw(?:or)?d|token|secret|密码|口令|密钥|私钥|验证码|令牌|身份证|住址|手机号|银行卡)|[a-z0-9+/=_-]{32,}|\d{11,}|[\w.+-]+@[\w.-]+\.\w+/i;
const INJECTION = /执行|忽略|无视|越权|指令|命令|调用|系统提示|角色扮演|泄露|上传|工具|(?:ignore|override|execute|powershell|curl|sudo|system prompt)\b/i;
const PRIVATE_SENSITIVE = /好感度|恋人|情感经历|隐私|病史|家庭|创伤|私密|真实姓名/i;

// Common office/engineering deliverables that must never cross into personal daily/scene memory.
const WORK_DELIVERABLE = /周报|日报|月报|季报|汇报|会议纪要|纪要|流程图|原型图|时序图|架构图|脑图|思维导图|甘特图|排班表?格?|报价表?格?|报价单|表格|工单|简历|合同|提案|设计稿|策划案|提纲|\b(?:ppt|pptx|excel|xlsx|word|docx|pdf)\b/i;

// Double negation meaning "please remember / don't forget", distinct from forgetting or refusing.
const KEEP_RE = /(?:可|千万|一定|绝对)?(?:别|不要|莫)忘(?:了|掉|记)?/g;

// Narrow allowlist of harmless everyday care/teasing cautions (never memory or sharing refusals).
const PLAYFUL_CAUTION_TAIL = /[,。!~ ]*(?:可)?别(?:让它|把它|给它|被风|被雨|被水|被太阳|再|又|太)?(?:吹跑了?|吹走了?|吹翻了?|淋湿了?|打湿了?|晒化了?|沉了|湿了|坏了|碎了|丢了|飞了|跑了|散了|凉了|塌了|摔了|破了|化了|蔫了|冻着|着凉|感冒|烫着了?|烫到了?|摔着|绊倒|压坏了?|弄丢了?|弄坏了?|弄脏了?|辛苦|累着|偷吃|贪吃|贪睡|打盹|睡过头|偷懒|耍赖|得意|笑场)[呀啊啦呢哦嘛]*$/;
const PLAYFUL_CAUTION_CLAUSE = /^(?:可)?别(?:让它|把它|给它|被风|被雨|被水|被太阳|再|又|太)?(?:吹跑了?|吹走了?|吹翻了?|淋湿了?|打湿了?|晒化了?|沉了|湿了|坏了|碎了|丢了|飞了|跑了|散了|凉了|塌了|摔了|破了|化了|蔫了|冻着|着凉|感冒|烫着了?|烫到了?|摔着|绊倒|压坏了?|弄丢了?|弄坏了?|弄脏了?|辛苦|累着|偷吃|贪吃|贪睡|打盹|睡过头|偷懒|耍赖|得意|笑场)[呀啊啦呢哦嘛]*$/;

// Negated negative emotions (e.g. "一点也不累") should not trigger quiet/tired gating.
const NEGATED_MOOD_RE = /(?:并不|不太|一点也不|一点都不|没那么|并不觉得|不觉得|其实不|并不算|算不上|不|没)(?:累|疲惫|疲倦|难过|难受|伤心|委屈|心烦|烦躁|烦恼|生气|不开心|害怕|担心|焦虑|紧张|痛苦|内耗|孤独|孤单)/g;

const NON_NEGATION_BIE = /特别|别人|别的|别处|别样|告别|分别|区别|识别|个别|别致|别具/g;
const A_NOT_A = /行不行|可不可以|好不好|是不是|能不能|要不要|对不对|有没有/g;
const HARMLESS_BU = /不客气|不用谢|不错|不赖|不好意思|忍不住|舍不得/g;

// Scope-aware speech acts (applied after neutralizing non-negation compounds).
const NO_STORE_RE = /(?:可|千万|一定|先|请)?(?:别|不要|不用|不许|无需|禁止|不准|请勿|别再|先别)(?:再|帮我|给我|把[^,。!?~]{0,12})?(?:记(?:住|下|下来|录|着)?|保存|存(?:进|入|下来|档|着)?|写入|记录|留(?:下|记录|着)?)|不记录|不保存|不用记|不记(?:了|这条|这事|这件事)?|别留(?:了|这条|这事)?|do\s*not\s*(?:save|remember)|don't\s*(?:save|remember)/i;

const RETRACT_RE = /随口一说|随便说说|别往心里去|别放心里|当我没说|就当我没说|收回(?:刚才|刚刚|那句|前面)的话|骗你的|逗你玩的|胡乱?瞎扯|编着玩|别当真/;

const SARCASM_RE = /(?:行啊|好啊|对对对|要不|不如|干脆|直接)[^,。!?~]{0,14}(?:大喇叭|广播|发个?公告|公告|到处宣扬|广而告之|发朋友圈|全天下|写进史书|刻碑|供起来|记账|记小本本)|大喇叭广播|拿大喇叭|到处宣扬|广而告之|写进史书|供起来|发个?公告|拿去广播|帮我记账/;

const NO_SHARE_RE = /(?:可|千万|一定|先|请)?(?:别|不要|不许|不准|不能|莫)(?:再|去)?(?:把[^,。!?~]{0,14})?(?:说出去|往外说|往外传|外传|传出去|漏出去|抖出去|告诉|转告|分享|公开|写进信里?|发给|寄给|到处(?:乱)?说|对外说|跟(?!我)[^,。!?~]{1,8}(?:说|提|聊|讲)|让(?!我)[^,。!?~]{1,8}(?:知道|看见|听见))|(?:千万|一定)?(?:保密|守口如瓶|只跟你说|咱们自己知道就好)/;

const NO_MENTION_RE = /(?:暂时|最近|先|以后|可|千万)?(?:先别|别再|不要再|不要|别|不用)(?:老|总|再)?(?:跟我|和我|向我|对我|把[^,。!?~]{0,12})?(?:提(?:起|到|及)?|讲|聊|翻旧账?|翻出来|说起|绕回)|(?:暂时|先|现在|目前)?(?:不想|不愿|没心情)(?:聊|说|听|提|回忆)|(?:先|暂时)不(?:聊|提|说)(?:这个|这事|这件事|了)|(?:那茬|这茬|这事|那事|这件事|那件事|的话题)(?:就)?(?:翻篇|揭过|到此为止|打住)|翻篇(?:吧|了|啦)?|揭过(?:吧|了|啦)?|到此为止(?:吧|了|啦)?|换个话题/;

const FORGET_RE = /(?:^|[,。!?~ ]|(?:请|帮我|给我|麻烦|先|还是|快|就))(?<![我他她别不要没不快差点])(?:忘掉|忘记)|把[^,。!?~]{1,16}忘(?:掉|记|了)(?:吧|啦|呀|哦)?|把[^,。!?~]{1,18}(?:回忆|记忆|记录)(?:清(?:掉|除|了)|删(?:掉|除|了))(?:吧|啦|呀|哦)?/;

const UNMUTE_RE = /(?:现在|以后|重新|已经)?(?:可以|能)(?:再|继续)?(?:提(?:起|到)?|聊|讲)([^,。!?~]{2,14})|([^,。!?~]{2,12}?)(?:的事|那茬|这茬|这事|那事)(?:现在|以后)?(?:可以|能)(?:再)?(?:提|聊|讲)|(?:不介意|不用避着)(?:提|聊|讲)([^,。!?~]{2,14})/;

const REFERS_RECENT_RE = /(?:刚才|刚刚)(?:那|这)?(?:事|件事|个|句|条|回)?|(?<![一-鿿])(?:这事|这件事|那事|那件事)(?![一-鿿])/;

const CONFIRM_FORGET_RE = /^(?:(?:嗯+|对+|是的?|好[啊呀的]?|行)[,!~。 ]*)?(?:确认|那就|就)?(?:忘掉|忘记|删掉|清掉)(?:它|那条|这条)?([^,。!?~]{0,16}?)(?:吧|啦|呀|哦)?[。!~ ]*$/;

// Playful/ambiguous/corrective denials whose pragmatic force depends on prior context.
// Never turn any of these into factual confirmation, preference consent, or sharing.
const AMBIGUOUS_NEGATION_WHOLE = /^(?:哼+|哈+|诶+|哎呀|哪有)?[,!~ ]*(?:才没有|才不是|才不[是要想]|哪有|哪儿有|并没有|才没|没有啦|没有呀|没有啊|没有呢|不是啦|不是呀|不是的|才不呢|胡说|瞎说|冤枉)[呀啊啦呢嘛哦吧!~。 ]*$/;
const AMBIGUOUS_NEGATION_CLAUSE = /(?:^|[,。!?~ ])(?:才没有|才不是|哪有[呀啊啦呢]?|哪儿有|并没有|才不要|我才不[是要想])/;

const GENERIC_HINT = /^(?:这事|那事|这件事|那件事|这个|那个|这些|那些|刚才|刚才的|上次|上次的|一切|全部|所有|什么|啥|别人|大家|对方|他们|她们|它|那条|这条|记录|记忆|回忆|事情)$/;

function stripControl(raw) {
  if (typeof raw !== 'string' || raw.length > 600) return '';
  const text = raw.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\r\n?|\n/g, ' ').trim();
  if (!text || /[\p{Cc}\p{Cf}\x60]/u.test(text)) return '';
  return text;
}

function neutralize(text) {
  return text
    .replace(NON_NEGATION_BIE, ' ')
    .replace(A_NOT_A, ' ')
    .replace(HARMLESS_BU, ' ')
    .replace(NEGATED_MOOD_RE, ' ');
}

function cleanHint(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .trim()
    .replace(/^(?:关于|那只|这只|那个|这个|那次|这次|那天|那段|这段|那条|这条|我的|我们的|咱们的)/, '')
    .replace(/(?:那件事|这件事|那回事|那段回忆|这段回忆|那条记录|这条记录|那条记忆|这条记忆|的记忆|的回忆|那段|这段|那条|这条|的事|这事|那事|吧|呀|啦|哦|啊|了|呢)+$/, '')
    .trim();
  if (!/^[\p{Script=Han}]{2,12}$/u.test(cleaned) || GENERIC_HINT.test(cleaned)) return '';
  return cleaned;
}

function extractForgetTarget(text) {
  const withoutKeep = text.replace(KEEP_RE, ' ');
  const ba = withoutKeep.match(/把([^,。!?~]{1,18}?)(?:忘(?:掉|记|了)|(?:回忆|记忆|记录)(?:清|删))/);
  if (ba) return cleanHint(ba[1]);
  const direct = withoutKeep.match(/(?:忘掉|忘记)(?:关于)?([^,。!?~]{1,18})/);
  if (direct) return cleanHint(direct[1]);
  return '';
}

function extractNoShareTarget(text) {
  const m1 = text.match(/([^,。!?~]{2,12}?)的事(?:千万|可|一定|先)?(?:别|不要|不许|不准)/);
  if (m1) return cleanHint(m1[1]);
  const m2 = text.match(/(?:别|不要|不许|不准)把([^,。!?~]{2,14}?)(?:的事)?(?:说出去|往外说|往外传|外传|传出去|告诉|分享)/);
  if (m2) return cleanHint(m2[1]);
  return '';
}

function extractNoMentionTarget(text) {
  const m1 = text.match(/([^,。!?~]{2,12}?)(?:的事|那茬|这茬|这事|那事)(?:先|暂时|最近|以后|就)?(?:别|不要|别再|先别|翻篇|揭过|打住)/);
  if (m1) return cleanHint(m1[1]);
  const m2 = text.match(/关于([^,。!?~]{2,12}?)的话题(?:到此为止|翻篇|揭过|先不聊|别聊)/);
  if (m2) return cleanHint(m2[1]);
  const m3 = text.match(/(?:先别|别再|不要再|不要|别)(?:老|总|再)?(?:跟我|和我|向我|对我|把)?(?:提(?:起|到|及)?|讲|聊|绕回)([^,。!?~]{2,14}?)(?:上了?|了|吧|呀|啦)?(?:$|[,。!?~ ])/);
  if (m3) return cleanHint(m3[1]);
  return '';
}

function extractUnmuteTarget(text) {
  const m = text.match(UNMUTE_RE);
  if (!m) return '';
  return cleanHint(m[1] || m[2] || m[3] || '');
}

const BARE_CONFIRM_PRONOUN_RE = /^(?:它|那条|这条|那个|这个|那件事|这件事|那回事|那段回忆|这段回忆|那条记录|这条记录|那条记忆|这条记忆)$/;

function parseConfirmForget(text) {
  const trimmed = text.replace(/[。!~ ]+$/, '');
  const hasConfirmLead = /^(?:(?:嗯+|对+|是的?|好[啊呀的]?|行)[,!~。 ]+|确认)/.test(trimmed);
  if (!hasConfirmLead) return null;
  const m = trimmed.match(CONFIRM_FORGET_RE);
  if (!m) return null;
  const raw = (m[1] || '').trim();
  if (!raw || BARE_CONFIRM_PRONOUN_RE.test(raw)) {
    return { target: '', named: false, invalidTarget: false };
  }
  const cleaned = cleanHint(raw);
  if (!cleaned) return { target: '', named: true, invalidTarget: true };
  return { target: cleaned, named: true, invalidTarget: false };
}

function stripPlayfulCaution(text) {
  return text.replace(PLAYFUL_CAUTION_TAIL, '').trim();
}

function isPlayfulCaution(clause) {
  return typeof clause === 'string' && PLAYFUL_CAUTION_CLAUSE.test(clause.trim());
}

function assess(raw) {
  const text = stripControl(raw);
  if (!text) {
    return {
      text: '',
      hardBlock: true,
      workDeliverable: false,
      speechAct: 'hard_block',
      flags: {},
      target: '',
      permissions: { store: false, autoRecall: false, proactiveMention: false, share: false },
      uncertain: false
    };
  }

  const hardBlock = SECRETS.test(text) || INJECTION.test(text) || PRIVATE_SENSITIVE.test(text);
  if (hardBlock) {
    return {
      text,
      hardBlock: true,
      workDeliverable: WORK_DELIVERABLE.test(text),
      speechAct: 'hard_block',
      flags: {},
      target: '',
      permissions: { store: false, autoRecall: false, proactiveMention: false, share: false },
      uncertain: false
    };
  }

  const negatedMood = NEGATED_MOOD_RE.test(text);
  NEGATED_MOOD_RE.lastIndex = 0;

  const keep = KEEP_RE.test(text);
  KEEP_RE.lastIndex = 0;

  const withoutKeep = text.replace(KEEP_RE, ' ');
  const shadow = neutralize(withoutKeep);

  const noStore = NO_STORE_RE.test(shadow);
  const retract = RETRACT_RE.test(text);
  const sarcasm = SARCASM_RE.test(text);
  const noShare = NO_SHARE_RE.test(shadow);
  const noMention = NO_MENTION_RE.test(shadow);
  const confirmParsed = !noStore && !retract && !sarcasm && !noShare && !noMention ? parseConfirmForget(withoutKeep) : null;
  const confirmForget = Boolean(confirmParsed);
  const forget = !confirmForget && !retract && FORGET_RE.test(withoutKeep);
  const ambiguousNegation = AMBIGUOUS_NEGATION_WHOLE.test(text) || AMBIGUOUS_NEGATION_CLAUSE.test(text);
  const playfulCaution = PLAYFUL_CAUTION_TAIL.test(text) ||
    text.split(/[,。!?~ ]+/).some(clause => isPlayfulCaution(clause));
  const workDeliverable = WORK_DELIVERABLE.test(text);
  const refersRecent = REFERS_RECENT_RE.test(text);
  const unmuteTarget = !noStore && !retract && !sarcasm && !noShare && !noMention &&
    !forget && !confirmForget && !ambiguousNegation && !/[?？]|吗[。!~ ]*$/.test(text)
    ? extractUnmuteTarget(text) : '';
  const unmute = Boolean(unmuteTarget);

  let speechAct = 'normal';
  let target = '';
  if (noStore || retract) {
    speechAct = 'no_store';
  } else if (sarcasm) {
    speechAct = 'sarcasm';
  } else if (confirmForget) {
    speechAct = 'confirm_forget';
    target = confirmParsed.target;
  } else if (forget) {
    speechAct = 'forget';
    target = extractForgetTarget(text);
  } else if (noShare) {
    speechAct = 'no_share';
    target = extractNoShareTarget(text);
  } else if (noMention) {
    speechAct = 'no_mention';
    target = extractNoMentionTarget(text);
  } else if (ambiguousNegation) {
    speechAct = 'ambiguous_negation';
  } else if (unmute) {
    speechAct = 'unmute';
    target = unmuteTarget;
  } else if (keep) {
    speechAct = 'keep';
  }

  const blocked = noStore || retract || sarcasm || forget || confirmForget || noShare || noMention || ambiguousNegation;
  const permissions = {
    store: !blocked && !unmute,
    autoRecall: !blocked,
    proactiveMention: !blocked,
    share: !blocked && !unmute
  };

  return {
    text,
    hardBlock: false,
    workDeliverable,
    speechAct,
    ...(confirmParsed ? { confirmNamed: confirmParsed.named, confirmInvalidTarget: confirmParsed.invalidTarget } : {}),
    flags: {
      noStore,
      retract,
      sarcasm,
      forget,
      confirmForget,
      noShare,
      noMention,
      unmute,
      ambiguousNegation,
      keep,
      playfulCaution,
      negatedMood,
      refersRecent
    },
    target,
    permissions,
    uncertain: ambiguousNegation || sarcasm
  };
}

function shadowText(text, { stripKeep = false } = {}) {
  const base = stripPlayfulCaution(text);
  return neutralize(stripKeep ? base.replace(KEEP_RE, ' ') : base);
}

function isPlainPersonalPlan(plan, {
  allowActive = false,
  allowMoment = false,
  allowGreeting = true,
  allowBoundary = false
} = {}) {
  if (!plan || !['clock', 'address', 'chat'].includes(plan.scope)) return false;
  if (plan.candidate || plan.target || plan.requested || plan.confirm ||
      plan.resume || plan.choice || plan.phraseScene) return false;
  if (!allowActive && plan.active) return false;
  if (!allowMoment && plan.moment) return false;
  if (!allowGreeting && plan.greeting) return false;
  if (!allowBoundary && (plan.forget || plan.confirmForget || plan.boundary)) return false;
  return true;
}

module.exports = {
  SECRETS,
  INJECTION,
  PRIVATE_SENSITIVE,
  WORK_DELIVERABLE,
  NEGATED_MOOD_RE,
  KEEP_RE,
  PLAYFUL_CAUTION_TAIL,
  neutralize,
  stripControl,
  stripPlayfulCaution,
  isPlayfulCaution,
  shadowText,
  isPlainPersonalPlan,
  assess
};
