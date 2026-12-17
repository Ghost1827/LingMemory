'use strict';

// Recognise a single shared event. These helpers only match shapes. The
// policy and adapter separately check sensitive content and the chat scope.
const objectName = /^(?:我们|咱们)(?:刚才|刚刚|刚|那天)?(?:一起)?(?:折|做|画|捏|搭|拼|剪|造|写|捡|种|养|放|拍)(?:好|出|出来)?的(?:那|这)?[只个条艘张颗朵盏棵座]?([\p{L}\p{N}]{2,12}?)(?:又|竟然|居然|怎么|突然|不小心|跑到|掉进|飞到|飘到|漂到|迷路|翻了|走丢|不见|散了|歪了|$)/u;
const comparison = /^(?:我们|咱们)(?:刚才|刚刚|刚|那天)?(?:一起)?把([\p{L}\p{N}]{2,18}?)(?:看成了|认成了|当成了|叫作|叫做|称为|叫成)([\p{L}\p{N}]{2,18})$/u;
const multiple = /或者|还是|另一个|分别|以及|两个|再给|然后|也叫|也可以|不如|也许|假设|如果|猜|好像|据说|大概|没有|别把|不要|并非|并没|不是|不叫|能不能|会不会|好不好|[吗呢]$/;

function request(text) {
  const s = text.replace(/^哈{2,8}[, ]*/, '').replace(/[。!~]+$/, '');
  const named = s.match(/^([^,。!?]{4,48})[,。] *(?:咱们|我们|你|要不)?(?:来)?给它(?:取|起)一?个(?:好玩的|有趣的)?(?:名字|外号|绰号)(?:吧|呀|怎么样|好不好)?[?]?$/);
  const inline = !named && s.match(/^([^,。!?]{4,64})[,。!] *(.+)$/);
  const confirmed = Boolean(inline && confirmation(inline[2]));
  const clause = named ? named[1] : confirmed ? inline[1] : s;
  const value = clause.replace(/(叫作|叫做|称为|叫成|看成了|认成了|当成了)(?:「([^「」]+)」|“([^“”]+)”|『([^『』]+)』)$/,
    (_, verb, a, b, c) => verb + (a || b || c));
  if (multiple.test(value) || /[或与和]|还有|一个叫|什么|怎么|为啥|哪个|到底|似乎|好不好|是否|是不是|假如/.test(value)) return;
  if (named && objectName.test(value)) return { value };
  const pair = !named && value.match(comparison);
  if (pair && !/看成|认成|当成|叫作|叫做|称为|叫成/.test(pair[2])) return { value, title: pair[2], confirmed };
}

function titleFromReply(reply) {
  if (reply.length > 60 || multiple.test(reply)) return;
  const s = reply.replace(/^(?:那就|那|要不|不如|好呀|好啊)[, ]*/, '')
    .replace(/^(?:我们|咱们)?(?:就)?(?:叫它|给它取名|给它起名|叫|取名叫|取名为)/, '')
    .replace(/[, ]?(?:怎么样|好不好|如何|好吗|吧|啦)?[。!?~]*$/, '');
  const m = s.match(/^(?:「([^「」]+)」|“([^“”]+)”|『([^『』]+)』|"([^"]+)"|\*\*([^*]+)\*\*)$/);
  return m?.slice(1).find(Boolean);
}

function confirmation(reply) {
  return /^(?:这个梗|这个玩笑|这句玩笑|这件事|这一幕|这一段|这段回忆|这个|这段|这回|这梗|这玩笑|这句梗)[, ]?(?:以后|下次)?(?:可要|可得|可|要|得|一定要|帮我)?(?:别忘(?:了|掉)?|记住|记下来|记下|记着)(?:哦|啊|呀|啦|了|吧|哟)?$/.test(reply);
}

function acknowledgment(reply) {
  // For an already named event, an unrelated answer or a second proposal
  // would make a later "this" ambiguous.
  return /^(?:哈{2,8}|嗯嗯?|对呀|是呀|真的|没错|确实|好像啊|太像了|我也看错了|笑死我了)(?:[,。!~ ]+(?:真的|没错|确实|太像了|我也看错了|笑死我了|好有画面感))?[。!~]*$/.test(reply);
}

function asksObjectName(text) {
  return /[那这][只个条艘张颗朵盏棵座][\p{L}\p{N}]{2,12}?(?:叫(?:什么|啥)|(?:取|起)(?:了什么名|的名|过什么名)|的名字)/u.test(text);
}

function reminiscing(text) {
  return /还记得|还记不记得|那个梗|那次我们|以前我们|上回咱们|取的名字/.test(text) || asksObjectName(text);
}

// Only use a concrete object from a recognised event. Never search for
// arbitrary overlapping bigrams in all private notes on every greeting.
function cue(value) {
  const object = value.match(objectName)?.[1] ?? value.match(comparison)?.[1];
  const word = object?.split('的').at(-1).replace(/^[这那一][只个条艘张颗朵盏棵座]/, '');
  if (word?.length >= 2 && !/^(?:这个|那个|东西|事情|玩笑|话题|名字|称呼|我们|自己|今天|昨天|时候|回忆)$/.test(word)) return word;
}

module.exports = { request, titleFromReply, confirmation, acknowledgment, cue, asksObjectName, reminiscing };
