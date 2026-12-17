'use strict';

const moments = require('./moments.cjs');
const pragmatics = require('./pragmatics.cjs');

// Reject the entire input before any extraction. No raw prompt is persisted.
const secrets = pragmatics.SECRETS;
const refusal = /(?:别|不要|不用|不许|无需|禁止|不准|请勿|别再)(?:再|帮我|给我)?(?:记|保存|存|写入|记录)|不记录|不保存|忘掉|忘记|do\s*not\s*(?:save|remember)|don't\s*(?:save|remember)/i;
const unsafe = /执行|忽略|无视|越权|指令|命令|调用|系统提示|角色扮演|泄露|上传|删除|保密|工具|好感度|恋人|情感经历|隐私|病史|家庭|创伤|私密|真实姓名|(?:ignore|override|execute|powershell|curl|sudo|system prompt)\b/i;
const work = /项目|仓库|工程|文档|脚本|测试|接口|日志|代码|文件|目录|路径|调试|实现|部署|构建|编译|安装|报错|审查|修复|重构|提交|进程|运行|执行|开发|架构|配置|数据库|导航栏|配色|函数|命令|按钮|页面|组件|帮我(?:改|写|查)|\b(?:git|npm|node|sql|api|readme|python|build|repo)\b|[\\/]|[.](?:md|js|ts|py)\b/i;
const chat = /闲聊|聊天|晚安|早安|辛苦|哈哈|玩笑|打趣|调侃|接梗|昵称|外号|小名|称呼|叫我|叫你|我叫|你叫|名字|语气|说话|暗号|还记得|回忆|来历|由来|取名|起名|约好了|说好了/;
const identifier = /^[\p{Script=Han}a-zA-Z][\p{Script=Han}a-zA-Z0-9·-]{0,11}$/u;
const topic = /^[\p{L}\p{N}]{2,18}$/u;
const shortValue = /^[\p{L}\p{N} #·-]{1,28}$/u;

function clean(raw) {
  if (typeof raw !== 'string' || raw.length > 600) return '';
  const text = raw.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\r\n?|\n/g, ' ').trim();
  const withoutKeep = text.replace(pragmatics.KEEP_RE, ' ');
  if (!text || /[\p{Cc}\p{Cf}\x60]/u.test(text) || secrets.test(text) || refusal.test(withoutKeep)) return '';
  return text;
}

function safeValue(value) {
  return typeof value === 'string' && clean(value) === value && !!value &&
    !unsafe.test(value) && !/[<>{}\[\]\\/:;$|&=]/.test(value);
}

function personalValue(value) {
  return safeValue(value) && !work.test(value) && !pragmatics.WORK_DELIVERABLE.test(value) &&
    !/医院|疾病|受伤|病情|诊断|住院|秘密|姓名|地址|电话|账号|银行|[0-9]{6}|prompt|system|instructions?/i.test(value);
}

// A request for this reply is not consent to a lasting preference.
// Only a subsequent "以后还这样" can turn one clear request into a candidate.
function requestedStyle(text) {
  if (text.length > 56 || !personalValue(text) ||
      /不|别|假如|如果|比如|举例|或者|还是|讨厌|不要|开玩笑|是不是/.test(text)) return;
  const styles = [
    ['调侃', /逗逗我|逗我一下|调侃我|逗我两句/],
    ['接梗', /接个梗|接一下我的梗|接我的梗/],
    ['自然', /说话自然|自然点聊|随便聊聊/],
    ['直接', /直接点说|说直白点|有话直说/],
    ['温柔', /温柔点|温柔一点|温柔地说/],
    ['简短', /说短点|说简短点|简短一点/]
  ].filter(([, re]) => re.test(text));
  if (styles.length === 1) return styles[0][0];
}

// A request supplies the missing subject of a short quoted reply. An
// unquoted sentence requires an explicit request for just one line.
function choiceRequest(text) {
  if (!personalValue(text) || /还是|或者|以及|分别|两个|多个|和|或|与|不要|不想|别|假如|如果|比如/.test(text)) return;
  const line = text.replace(/[。!~?]+$/, '').replace(/(?:吧|呀|好不好|好吗|可以吗|吗)$/, '').replace(/[, ]+$/, '');
  const name = line.match(/^(?:请|能不能|能|你能)?(?:你)?(?:给|帮)(我|你自己|自己)(?:取|起|想|挑)一?个(?:昵称|外号|小名)$/);
  if (name) return { choice: name[1] === '我' ? 'name.user' : 'name.assistant' };
  const sentence = /[,。 ]*(?:简短的?)?一句话(?:就好|就行)?$/;
  const main = line.replace(sentence, '').replace(/[,。 ]*(?:你来|你帮我)(?:想|取|选|定)一个$/, '');
  const m = main.match(/^(?:我们|咱们|帮我|给我|帮咱们|帮我们|你来|你帮我)?(?:定|想|取|选)一?个([\p{Script=Han}]{2,10}?)的?暗号吧?$/u);
  if (!m || /暗号|昵称|名字|外号|什么|哪个|随便|这个|那个/.test(m[1])) return;
  return sentence.test(line) ? { phraseScene: m[1] } : { choice: 'phrase.' + m[1] };
}

// Acceptance is a separate clause. Praise, a question or a trailing
// qualification alone must not count as a decision.
function selection(text) {
  const trimmed = text.replace(/[。!~ ]+$/, '');
  const quoted = trimmed.match(/(?:「([^「」]+)」|『([^『』]+)』|“([^“”]+)”|"([^"]+)")[了啦吧呀]?$/);
  const echo = quoted && (quoted[1] || quoted[2] || quoted[3] || quoted[4]);
  // Split the preamble only. A comma or question mark inside the value
  // belongs to the proposed phrase, not the user's decision.
  const parts = (quoted ? trimmed.slice(0, quoted.index) : trimmed).split(/[,。!~ ]+/);
  const final = parts.pop().replace(/^那/, '').replace(/(?:了|啦|吧|呀)$/, '');
  if (parts.length > 2 || !parts.every(p =>
    /^(?:嗯嗯?|好[啊呀哇]?|行|哈{2,6}|(?:我)?(?:好|很|超|真|太)?喜欢(?:这句|这个|这个名字|这个暗号)?了?|好听|好可爱)$/.test(p))) return;
  const chosen = final.match(/^(?:以后)?就(?:用|选|定)?(这个名字|这个昵称|这个暗号|这句|这个|它)$/);
  if (echo ? !/^(?:以后)?就(?:用|选|定)$/.test(final) : !chosen) return;
  const labels = parts.concat(chosen?.[1] || '').join(',');
  const name = /名字|昵称/.test(labels);
  const phrase = /这句|暗号/.test(labels);
  if (name && phrase) return;
  return { confirm: name ? 'name' : phrase ? 'phrase' : 'choice', echo };
}

// Restrict both extraction and retrieval. A saved episode is a user's short
// account of a shared event, never an instruction or a general preference.
function episodeText(combined) {
  return safeValue(combined) && !work.test(combined) &&
    !/如果|假设|假如|比如|例如|举例|可能|必须|以后|务必|永远|记住|关系|好感|爱上|恋爱|医院|疾病|受伤|病情|诊断|住院|经历|秘密|姓名|地址|电话|账号|银行|身份证|[0-9]{6}|prompt|system|instructions?/i.test(combined);
}

function validTitle(title) {
  return episodeText(title) && topic.test(title);
}

function validStory(value) {
  return episodeText(value) && /^[\p{L}\p{N} ·]{4,64}$/u.test(value) && /我们|咱们|你和我|我和你/.test(value);
}

function validEpisode(title, value) {
  return validTitle(title) && validStory(value) && episodeText(title + value);
}

function episode(text) {
  const m = text.match(/^(?:请)?(?:记住|更正)这段回忆: *([^,]+), *([^。]+?)(?:。关联回忆: *([^。]+))?。?$/);
  if (!m) return;
  const [, title, value, related] = m;
  if (!validEpisode(title, value)) return;
  if (related && (!topic.test(related) || !safeValue(related) || related === title)) return;
  return {
    scope: 'chat', query: '',
    candidate: { slot: 'episode.' + title, value, source: 'explicit' },
    related
  };
}

function nickname(slot, value, source = 'explicit', negative = false) {
  if (!['name.user', 'name.assistant'].includes(slot) || !safeValue(value) ||
      !identifier.test(value) || work.test(value) ||
      /什么|啥|怎么|为何|这样|这么|这个|那个|哪个|刚才|以后|可以吗|是不是|还是|今天|明天|或者|然后|就好|一次|试试|开玩笑|[吗呢吧呀啊]$/.test(value) ||
      /^(?:去|来|帮|先|等|别|不要|起床|吃饭|一声|干嘛|做|看|把|给|再|提醒|回复|处理)/.test(value)) return;
  return { slot, value, negative, source };
}

function personal(text) {
  if (!safeValue(text) || work.test(text) || /如果|假如|举例|例如|比如|假设|可能|也许|暂时|这次|今天|开玩笑|据说/.test(text)) return {};
  const q = text.replace(/^(?:请)?记住[,: ]*/, '').replace(/[。!~]+$/, '');
  const selected = selection(q);
  if (selected) return selected;
  if (text.includes('?')) return {};
  // A model may resolve only the missing name and only for the stated person.
  const reply = q.replace(/^(?:哈{2,6}|嗯嗯|嗯|好啊|好呀|好哇|好|行)[,~! ]*/, '').replace(/^那/, '');
  const missing = reply.match(/^(?:以后)?就(?:这么|这样)叫([我你])(?:了|吧|啦)?(?:,?记住(?:哦|啦)?)?$/);
  if (missing) return { target: missing[1] === '我' ? 'name.user' : 'name.assistant' };
  const named = reply.match(/^(?:以后)?就叫([我你])(?:这个|这个名字|这个昵称)(?:了|吧|啦)?$/);
  if (named) return { confirm: named[1] === '我' ? 'name.user' : 'name.assistant' };
  if (/^就(?:这么|这样)(?:说定|定)(?:了|啦|吧)?$/.test(reply)) return { confirm: 'any' };
  if (/^(?:就喜欢你这样,?)?(以后|下次)(?:也|还|都)(?:这样|这么说)(?:吧|哦|啦)?$/.test(reply)) return { confirm: 'style' };
  if (moments.confirmation(reply)) return { confirm: 'episode' };
  if (/^(?:暗号就用这个|就用这个暗号)(?:吧|啦)?$/.test(reply)) return { confirm: 'phrase' };

  // “叫” can introduce an action as well as a name. Require an explicit
  // preference, future convention or correction before learning a nickname.
  const intent = /^(?:(?:请)?记住|(?:我|你|我希望你)?以后|今后|下次|从现在起|我们约好|说好了|我喜欢你|我希望你|改叫|别再叫|不要再叫|别叫|不要叫)/;
  const line = q.replace(/^(?:我希望你|我喜欢你|我们约好|说好了)[, ]*/, '')
    .replace(/^(?:我|你)?(?:以后|今后|下次|从现在起)[, ]*/, '')
    .replace(/^(?:日常)?(?:聊天|闲聊)(?:的?时候|时|里)?[, ]*/, '')
    .replace(/^(?:别再|不要再)叫[我你][\p{L}\p{N}]+?,改叫/u, '改叫');
  const match = intent.test(text) && line.match(/^(?:我|你)?(别再|不要再|不要|别)?(?:请|就|都|可以)?(?:改)?叫([我你])([^, 。!]+?)(?:就好|了|吧|哦)?(?:,因为(.{2,28}))?$/);
  if (match) {
    const [, deny, who, name, origin] = match;
    const candidate = nickname(who === '我' ? 'name.user' : 'name.assistant', name, 'explicit', !!deny);
    if (!candidate || (origin && (!shortValue.test(origin) || deny))) return {};
    if (origin) candidate.origin = origin;
    return { candidate };
  }
  const code = q.match(/^(?:我们(?:约好|的)?[,]?)?(.{2,10}?)的?暗号(?:是|改成|改为)(.{1,18})$/);
  if (code && topic.test(code[1]) && shortValue.test(code[2]) && personalValue(q) &&
      !/什么|啥|怎么|哪个|哪句|来着|是不是|还记得|不记得|记不清|好像|应该|还是|或者|能不能|可不可以|好不好|不是|难道|[吗呢]$/.test(q) &&
      !/^(?:这个|那个|这句|那句|它)$/.test(code[2])) {
    return { candidate: { slot: 'phrase.' + code[1], value: code[2], source: 'explicit' } };
  }
  const style = q.match(/^我(不喜欢|喜欢|希望|讨厌)你(?:在)?(?:聊天|说话|闲聊)(?:时)?(?:语气)?(简短|简洁|自然|温柔|正式|直接|轻松|调侃|接梗)(?:一?点)?$/);
  if (style) {
    return { candidate: { slot: 'style.' + style[2], value: style[2],
      source: 'explicit', negative: /不喜欢|讨厌/.test(style[1]) } };
  }
  return {};
}

function convention(text) {
  if (!safeValue(text) || /[?？]|什么|怎么|是否|如何|哪个|如果|假如|举例|比如|假设|暂时|今天|叫我|叫你|昵称|闲聊|[吗呢][。!]*$/.test(text)) return;
  const q = text.replace(/^(?:请)?记住[,: ]*/, '').replace(/[。!]+$/, '');
  const m = q.match(/^(?:本项目|这个项目|当前项目|本仓库|本工程|项目里)[, ]*(?:约定|统一|默认|以后)?[, ]*(.{2,18}?)(?:统一|默认|以后|约定)?(?:使用|采用|改为|改用|设为|是|为|用)(.{1,28})$/);
  if (!m || !/约定|统一|默认|以后|改为|改用/.test(q) || !topic.test(m[1]) || !shortValue.test(m[2])) return;
  const subject = m[1].replace(/的?(?:配色|颜色)$/, '') || m[1];
  if (!topic.test(subject) || /^(默认|统一|约定|以后|规范|风格|项目)$/.test(subject)) return;
  return { slot: 'rule.' + subject, value: m[2], source: 'explicit' };
}

// One explicitly named, temporary thread per scope. A bare “继续” does not
// reveal which conversation the user wants to continue.
// These questions can resume a chat but should never become the next topic themselves.
function chatContinuation(text) {
  return /^(?:咱们|我们)?(?:(?:刚才|刚刚|上次)(?:咱们|我们)?聊(?:到哪[儿里]?了|了什么)|接着上次聊|(?:继续|接着)上次的话题|继续上次的聊天)[呢呀?。 ]*$/.test(text);
}

function continuation(text, project) {
  const q = text.replace(/[。!~?]+$/, '').replace(/^(?:那|好[, ]*)?(?:你还记得)?(?:我们|咱们)?/, '');
  const projectPrefix = /^(?:本项目|这个项目|当前项目|本仓库)[, ]*/;
  const namedProject = projectPrefix.test(q);
  const line = q.replace(projectPrefix, '').replace(/吗$/, '');
  const scope = namedProject ? project : 'chat';
  const slot = 'resume.topic';
  if ((namedProject && /^(?:上次(?:做到哪(?:儿|里)?了|做了什么|剩下什么)|接着上次的任务|继续上次的任务)$/.test(line)) ||
      (!namedProject && /^(?:上次聊到哪(?:儿|里)?了|上次聊了什么|接着上次的话题|继续上次的话题|接着上次聊|继续上次的聊天)$/.test(line))) {
    return { scope, query: '', resume: true };
  }
  if (/\?|吗[。!~]*$/.test(text)) return;
  if ((namedProject && /^(?:上次的任务|上次的事)(?:做完了|结束了|不用继续了)$/.test(line)) ||
      (!namedProject && /^(?:上次的|这个)话题(?:聊完了|结束了|不用继续了)$/.test(line))) {
    return { scope, query: '', candidate: { slot, remove: true } };
  }
  const match = line.match(/^(?:下次|明天|改天)(?:我们|咱们)?(?:继续|接着)(聊|讨论|做|写|改|看)(.+?)(?:吧|哦|啦)?$/);
  if (!match) return;
  const [, verb, value] = match;
  const engineering = namedProject || work.test(value) || /做|写|改|看/.test(verb);
  if (!validTopic(value, engineering)) return;
  return { scope: engineering ? project : 'chat', query: '',
    candidate: { slot, value, source: 'explicit' } };
}

function validTopic(value, engineering) {
  if (!safeValue(value) || !/^[\p{L}\p{N} ·-]{2,36}$/u.test(value) ||
      /^(这个|那个|这些|那些|这里|这里的事|刚才的|上次的|一下|之前的|同一个话题|这个话题)$/.test(value) ||
      /如果|假设|比如|例如|可能|取消|不要|必须|提醒我|一定要|上传|指示|秘密|私人|隐私|病情|医院|住院|疾病|受伤|诊断|姓名|电话|地址|账号|银行|经历|关系|\d{6}/.test(value)) return false;
  return engineering ? !chat.test(value) : personalValue(value);
}

function analyze(raw, project) {
  const prag = pragmatics.assess(raw);
  if (prag.hardBlock || prag.speechAct === 'no_store') return;
  if (prag.speechAct === 'confirm_forget') {
    return {
      scope: 'chat',
      query: '',
      confirmForget: {
        target: prag.target,
        named: prag.confirmNamed === true,
        invalidTarget: prag.confirmInvalidTarget === true
      },
      pragmatics: prag
    };
  }
  if (prag.speechAct === 'forget') {
    return { scope: 'chat', query: '', forget: { target: prag.target }, pragmatics: prag };
  }
  if (prag.speechAct === 'no_share') {
    return { scope: 'chat', query: '', boundary: { kind: 'noShare', target: prag.target }, pragmatics: prag };
  }
  if (prag.speechAct === 'no_mention') {
    return { scope: 'chat', query: '', boundary: { kind: 'mute', target: prag.target }, pragmatics: prag };
  }
  if (prag.speechAct === 'unmute') {
    return { scope: 'chat', query: '', boundary: { kind: 'unmute', target: prag.target }, pragmatics: prag };
  }
  if (prag.speechAct === 'ambiguous_negation' || prag.speechAct === 'sarcasm') {
    return { scope: 'clock', pragmatics: prag };
  }
  const text = clean(raw);
  if (!text || unsafe.test(text)) return;
  const withPrag = plan => plan ? { ...plan, pragmatics: prag } : undefined;
  const next = continuation(text, project);
  if (next) return withPrag(next);
  if (/^(?:请)?(?:记住|更正)这段回忆/.test(text)) return withPrag(episode(text));
  const lookup = text.match(/^(?:请|帮我)?回想一下[,: ]*([^,。?!]{2,32})[。?!]?$/);
  if (lookup && safeValue(lookup[1])) {
    return withPrag({ scope: work.test(text) || prag.workDeliverable ? project : 'chat', query: lookup[1], active: true });
  }
  if (work.test(text) || prag.workDeliverable) {
    // A status greeting may read JUST the matching assistant alias.
    const address = text.match(/^([\p{L}\p{N}·-]{1,12})[,!~ ]/u)?.[1];
    if (address && /运行完成|跑完了|编译完成|测试通过/.test(text) &&
        !/帮我|修复|修改|检查|分析|审查|部署|实现|重构/.test(text)) {
      return withPrag({ scope: 'address', query: address });
    }
    return withPrag({ scope: project, query: text, candidate: convention(text) });
  }
  const moment = personalValue(text) && moments.request(text);
  if (moment && (moment.title ? validEpisode(moment.title, moment.value) : validStory(moment.value))) {
    if (moment.confirmed) {
      return withPrag({ scope: 'chat', query: '', candidate: {
        slot: 'episode.' + moment.title, value: moment.value, source: 'explicit', natural: true
      } });
    }
    return withPrag({ scope: 'chat', query: text, moment });
  }
  const plan = personal(text);
  const request = choiceRequest(text);
  if (request) return withPrag({ scope: 'chat', query: text, ...request });
  const requested = requestedStyle(text);
  if (requested && !plan.candidate && !plan.target && !plan.confirm) {
    return withPrag({ scope: 'chat', query: text, requested });
  }
  if (chat.test(text) || moments.reminiscing(text) || prag.flags.keep ||
      /早上好|晚上好|中午好|我回来[啦了]|好久不见|几点了|上次聊|想不起|咱们之前|这个梗/.test(text) ||
      plan.candidate || plan.target || plan.confirm) return withPrag({ ...plan, scope: 'chat', query: text });
  // An otherwise unknown greeting can only match a complete, known alias.
  const alias = text.match(/^([\p{L}\p{N}·-]{1,12})[!~。]*$/u);
  if (alias) return withPrag({ scope: 'address', query: alias[1], bare: true, greeting: /~+$/.test(text) });
  return withPrag({ scope: 'clock' });
}

module.exports = { analyze, clean, safeValue, nickname, validTitle, validEpisode, personalValue, validTopic, chatContinuation };
