'use strict';

const { hash } = require('./store.cjs');
const { clean, nickname, validTitle, validEpisode, personalValue } = require('./policy.cjs');

// The adapter sees the final response, the database sees only a typed target
// and a one-way comparison value. Do not mine transcripts or earlier turns.
function phraseFingerprint(value) {
  if (!personalValue(value) || value.length > 24 ||
      !/^[\p{L}\p{N}·-]+(?:,[\p{L}\p{N}·-]+)?[?!。]?$/u.test(value) ||
      /还是|或者|以及|也可以|也行|换成|任选|另一个|也叫|然后|比如|例如|不如|暗号|建议|我想|我觉得|我选|可以用|就用|如何|怎么样|好吗|抱歉|不行|无法|不能|没法|不了|我不|不知道|没想好|请问|什么|哪种|^好[的呀啊吧,]|^可以|^行[啊呀,]/.test(value) ||
      value.replace(/[,?!。]/g, '').length < 3) return;
  return hash(value);
}

function unambiguous(value) {
  return personalValue(value) && !/或者|还是|以及|也可以|也行|换成|任选|另一个|也叫|然后|比如|例如/.test(value);
}

function validPhrase(value, verified) {
  return /^[\p{L}\p{N}·-]{1,18}$/u.test(value) || (verified && Boolean(phraseFingerprint(value)));
}

function assisted(target, value, verified = false) {
  if (!unambiguous(value)) return;
  if (target.startsWith('name.')) return nickname(target, value, 'assisted');
  if (target.startsWith('episode.')) {
    const title = target.slice('episode.'.length);
    if (!validEpisode(title, value)) return;
  } else if (target.startsWith('phrase.')) {
    if (!validPhrase(value, verified)) return;
  } else if (target.startsWith('style.')) {
    if (target !== 'style.' + value || !/^(简短|简洁|自然|温柔|正式|直接|轻松|调侃|接梗)$/.test(value)) return;
    return { slot: target, value, negative: false, source: 'assisted' };
  } else return;
  return { slot: target, value, source: 'assisted' };
}

// The adapter cannot see the pending question. Tell the core which types
// the one quoted answer fits, without sending the surrounding reply.
function quotedChoice(text) {
  if (text.length > 80 || !personalValue(text) || /或者|还是|也可以|另一个|比如|不叫|不用|改成|两个|分别|暗号|昵称|叫我|叫你/.test(text)) return;
  const line = text.replace(/^(?:那就|那|我选|我投|我提议|不如|要不|我想到一个|我喜欢)[, ]*/, '')
    .replace(/[, ]?(?:怎么样|如何|好不好|好吗|吧|一票)?[。!?~ ]*$/, '');
  const match = line.match(/^(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|\*\*([^*]+)\*\*|『([^『』]+)』)$/);
  if (!match) return;
  const value = match[1] || match[2] || match[3] || match[4] || match[5];
  if (!unambiguous(value)) return;
  const name = Boolean(nickname('name.user', value));
  const phrase = validPhrase(value, true);
  if (name || phrase) return { name, phrase, fingerprint: hash(value) };
}

function accepts(kind, target) {
  if (kind === 'choice') return /^(name|phrase)\./.test(target);
  return kind === 'any' || target === kind || target.startsWith(kind + '.');
}

function resolveOffer(turn, event) {
  const { target } = turn;
  const suggestion = event.offer;
  if (target?.startsWith('moment.')) {
    // A scene described by the user and a title in the reply form one
    // proposal. A second suggestion, or an unrelated answer, breaks it.
    if (!turn.expected || !event.casualReply || suggestion) return;
    const known = target.slice('moment.'.length);
    const title = known ? (event.acknowledged && known) : event.momentTitle;
    if (!title || !validTitle(title)) return;
    return { target: 'episode.' + title, fingerprint: turn.expected };
  }
  if (target?.startsWith('request.')) {
    const value = target.slice('request.'.length);
    if (suggestion) return suggestion.target === 'style.' + value ? suggestion : undefined;
    if (event.casualReply) return { target: 'style.' + value, fingerprint: hash(value) };
    return;
  }
  const sentence = target?.startsWith('phraseRequest.');
  if (!sentence && !target?.startsWith('choice.')) return suggestion;
  const slot = sentence ? 'phrase.' + target.slice('phraseRequest.'.length) : target.slice('choice.'.length);
  if (suggestion) return suggestion.target === slot ? suggestion : undefined;
  if (event.quoted?.[slot.split('.')[0]]) return { target: slot, fingerprint: event.quoted.fingerprint };
  if (sentence && event.phraseHash) return { target: slot, fingerprint: event.phraseHash };
}

function offer(raw) {
  const text = clean(raw);
  if (text.length > 100 || !personalValue(text)) return;
  const s = text.replace(/^(?:那好|好呀|好|那)[, ]*/, '')
    .replace(/[, ]?(?:好不好|好吗|行吗|怎么样|可以吗|要不要试试|吧|啦|吗)?[。!?~]*$/, '');
  let target, value;
  const name = s.match(/^(?:以后)?(我|你)?(?:以后)?(?:就|都|想)?叫(我|你)[「“]?([\p{L}\p{N}·-]{1,12})[」”]?$/u);
  const code = s.match(/^(?:以后)?(?:我们(?:的)?)?([\p{L}\p{N}]{2,10}?)的?暗号(?:就用|就是|是|改成|用)[「“]?([\p{L}\p{N}·-]{1,18})[」”]?$/u);
  const style = s.match(/^(?:以后)?我(?:以后)?(?:说话|聊天)(?:就)?(简短|简洁|自然|温柔|正式|直接|轻松|调侃|接梗)(?:一?点)?$/);
  const joke = s.match(/^(?:我们|咱们)把([\p{L}\p{N}]{2,24})(?:叫作|叫做|称为|叫成)[「“]([\p{L}\p{N}]{2,18})[」”]$/u);
  if (name && name[1] !== name[2]) {
    target = name[2] === '你' ? 'name.user' : 'name.assistant';
    value = name[3];
  } else if (code) {
    if (/什么|啥|怎么|哪个|哪句|来着|是不是|还记得|好像|应该|不是|难道/.test(s)) return;
    target = 'phrase.' + code[1];
    value = code[2];
  } else if (style) {
    target = 'style.' + style[1];
    value = style[1];
  } else if (joke) {
    target = 'episode.' + joke[2];
    value = s.replace(/[「」“”]/g, '');
  } else return;
  if (assisted(target, value)) return { target, fingerprint: hash(value) };
}

module.exports = { assisted, offer, phraseFingerprint, quotedChoice, accepts, resolveOffer };
