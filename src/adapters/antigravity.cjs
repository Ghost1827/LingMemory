'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const { exchange } = require('../postbox.cjs');

function onStart(config, input) {
  if (input?.hookEventName !== 'SessionStart' || !input.conversationId ||
      input.conversationId !== input.rootConversationId) return {};
  const message = exchange(config.postbox, 'antigravity', [input.conversationId], input.lastUserInput);
  return message ? { injectSteps: [{ systemMessage: { systemMessage: message } }] } : {};
}

if (require.main === module) {
  let output = {};
  try {
    const settings = path.resolve(__dirname, '../../settings.json');
    const config = JSON.parse(readFileSync(settings, 'utf8').replace(/^\uFEFF/, ''));
    output = onStart(config, JSON.parse(readFileSync(0, 'utf8')));
  } catch {
    // Invalid or missing configuration disables the bridge.
  }
  process.stdout.write(JSON.stringify(output) + '\n');
}

module.exports = { onStart };
