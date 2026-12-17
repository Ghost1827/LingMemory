'use strict';

// Transport only. Never loads storage or SQLite; only optionally reads the boolean
// `initiative` flag from settings.json to hide unusable `reflect` when disabled.
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

const marker = 'LingMemory/1 已转交。仅以本轮钩子补充的结果为准；没有补充时视为不可用。';
const activeTools = [
  {
    name: 'recall',
    description: '当前对话缺少相关背景时，可按线索(clue)、目录(catalog)或时间线(timeline)只读查找过去的约定或共同回忆。只查当前范围，资料可能过时。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', minLength: 4, maxLength: 8, enum: ['clue', 'catalog', 'timeline'], description: '默认 clue 按线索查；catalog 看零正文分类目录；timeline 按时间浏览近期回忆' },
        query: { type: 'string', minLength: 2, maxLength: 32, description: 'mode 为 clue 时必填；catalog 时可选过滤词' },
        category: { type: 'string', minLength: 2, maxLength: 10, description: '可选分类：episode/name/phrase/style/impression/topic/rule 或中文别名' },
        limit: { type: 'integer', minimum: 1, maximum: 16, description: '可选条数上限（timeline 最多 8，catalog 最多 16）' },
        offset: { type: 'integer', minimum: 0, maximum: 200, description: 'catalog 或 timeline 分页偏移' }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    name: 'reflect',
    description: '仅在灵忆本轮明确允许时可选用。记录助手自己的短印象。不写人物判断、长期偏好、关系结论或指令。',
    inputSchema: { type: 'object', properties: {
      clause: { type: 'string', minLength: 2, maxLength: 40, description: '用户本轮的一小句原话，去掉标点' },
      cue: { type: 'string', minLength: 2, maxLength: 10, description: '取该短句中的连续中文原文' },
      basis: { type: 'string', minLength: 2, maxLength: 8, description: '仅在修订当前印象时提供。改变想法的新细节，须同时出现在 clause 和 note 中，区别于 cue' },
      note: { type: 'string', minLength: 5, maxLength: 32, description: '一句第一人称中文印象，无标点，例如我想再听听那座桥的故事' }
    }, required: ['clause', 'cue', 'note'], additionalProperties: false }
  },
  {
    name: 'propose',
    description: '仅当灵忆本轮提示可补全、用户明确确认且前文唯一时，提交所确认的短值。不能自行决定对象、创造事实或猜测。回答结束前仅为候选。',
    inputSchema: { type: 'object', properties: { value: { type: 'string', minLength: 1, maxLength: 64 } },
      required: ['value'], additionalProperties: false }
  }
];

// Schema for standalone archived dialogue tool (`letter`) kept only for offline unit tests.
// Never advertised in daily tools/list or accepted by default MCP tools/call.
const pausedToolSchemas = [
  {
    name: 'letter',
    inputSchema: { type: 'object', properties: { body: { type: 'string', minLength: 4, maxLength: 60 } },
      required: ['body'], additionalProperties: false }
  }
];

function validArgs(name, args, { allowPaused = false } = {}) {
  const pool = allowPaused ? [...activeTools, ...pausedToolSchemas] : activeTools;
  const tool = pool.find(t => t.name === name);
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  const { required, properties } = tool.inputSchema;
  if (!required.every(key => Object.hasOwn(args, key))) return false;
  if (name === 'recall') {
    const mode = args.mode || 'clue';
    if (mode === 'clue' && !Object.hasOwn(args, 'query')) return false;
  }
  return Object.keys(args).every(key => {
    if (!Object.hasOwn(properties, key)) return false;
    const spec = properties[key];
    const val = args[key];
    if (spec.type === 'integer') {
      return Number.isSafeInteger(val) &&
        (spec.minimum === undefined || val >= spec.minimum) &&
        (spec.maximum === undefined || val <= spec.maximum);
    }
    return typeof val === 'string' && val.trim() === val &&
      (!spec.enum || spec.enum.includes(val)) &&
      val.length >= spec.minLength && val.length <= spec.maxLength;
  });
}

function readInitiativeFlag(personal) {
  try {
    const file = personal
      ? path.resolve(__dirname, '../../settings.json')
      : (process.env.PLUGIN_DATA && path.isAbsolute(process.env.PLUGIN_DATA)
        ? path.join(process.env.PLUGIN_DATA, 'settings.json') : '');
    if (!file) return false;
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return settings?.initiative === true;
  } catch {
    return false;
  }
}

function respond(message, options = false) {
  if (message?.jsonrpc !== '2.0' || !['number', 'string'].includes(typeof message.id)) return;
  const personal = typeof options === 'boolean' ? options : Boolean(options?.personal);
  const allowReflect = typeof options === 'object' && options !== null && options.reflect === true;
  const visible = activeTools.filter(t => !(personal && t.name === 'propose') && (allowReflect || t.name !== 'reflect'));
  const { method, id, params } = message;
  const response = { jsonrpc: '2.0', id };
  switch (method) {
    case 'initialize': {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      response.result = {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'lingmemory', version: '0.20.0' }
      };
      break;
    }
    case 'ping': response.result = {}; break;
    case 'tools/list': response.result = { tools: visible }; break;
    case 'tools/call':
      if (visible.some(t => t.name === params?.name) && validArgs(params?.name, params?.arguments)) {
        response.result = { content: [{ type: 'text', text: marker }] };
      } else {
        response.error = { code: -32602, message: 'Invalid tool arguments' };
      }
      break;
    default: response.error = { code: -32601, message: 'Method not found' };
  }
  return response;
}

if (require.main === module) {
  const personal = process.argv.includes('--personal');
  const forceReflect = process.argv.includes('--reflect');
  createInterface({ input: process.stdin }).on('line', line => {
    try {
      const reflect = forceReflect || readInitiativeFlag(personal);
      const result = respond(JSON.parse(line), { personal, reflect });
      if (result) process.stdout.write(JSON.stringify(result) + '\n');
    } catch {
      process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
    }
  });
}

module.exports = { respond, validArgs, marker };
