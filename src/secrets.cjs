'use strict';

// P4: Local secure API key storage for optional cloud review providers.
// - Uses Windows CurrentUser DPAPI via PowerShell stdin (never passes keys in CLI args).
// - Never writes plaintext keys to disk.
// - Never reads, imports, or reuses Codex/Antigravity/OpenAI subscription credentials.
// - Supports an injectable cipher backend for fast deterministic tests.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ALLOWED_PROVIDERS = new Set(['deepseek']);
const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function validateProvider(provider, { allowCustom = false } = {}) {
  if (typeof provider !== 'string' || !PROVIDER_RE.test(provider)) {
    throw new Error('无效的供应商标识');
  }
  if (!allowCustom && !ALLOWED_PROVIDERS.has(provider)) {
    throw new Error('不支持的回顾供应商：禁止自动切换未认证供应商');
  }
  return provider;
}

function secretFilePath(directory, provider, options) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('需要绝对路径目录');
  }
  const id = validateProvider(provider, options);
  return path.join(directory, 'secrets', 'provider-' + id + '.json');
}

function maskKey(key) {
  if (typeof key !== 'string' || !key) return '';
  if (key.length <= 8) return '***';
  return key.slice(0, 3) + '***' + key.slice(-4);
}

// Reject obviously malformed or subscription-style tokens/paths.
function validateApiKey(key) {
  if (typeof key !== 'string') throw new Error('密钥必须为字符串');
  const trimmed = key.trim();
  if (trimmed.length < 12 || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('密钥格式无效');
  }
  // Reject JWT / OAuth bearer blobs often used by host subscriptions rather than API keys.
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new Error('拒绝复用 OAuth/订阅令牌，请使用独立官方 API 密钥');
  }
  return trimmed;
}

function runDpapi(action, payload, provider) {
  if (process.platform !== 'win32') {
    throw new Error('当前平台缺少内置安全凭据后端，拒绝明文落盘');
  }
  const entropy = Buffer.from('lingmemory:secret:' + provider, 'utf8').toString('base64');
  const script = action === 'protect'
    ? [
        'Add-Type -AssemblyName System.Security;',
        '[Console]::InputEncoding = [System.Text.Encoding]::UTF8;',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        `$entropy = [Convert]::FromBase64String('${entropy}');`,
        '$plain = [Console]::In.ReadToEnd();',
        '$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain);',
        '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
        '[Console]::Out.Write([Convert]::ToBase64String($enc))'
      ].join(' ')
    : [
        'Add-Type -AssemblyName System.Security;',
        '[Console]::InputEncoding = [System.Text.Encoding]::UTF8;',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        `$entropy = [Convert]::FromBase64String('${entropy}');`,
        '$b64 = ([Console]::In.ReadToEnd()).Trim();',
        '$enc = [Convert]::FromBase64String($b64);',
        '$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
        '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))'
      ].join(' ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: payload,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error('本机 DPAPI 凭据操作失败');
  }
  return res.stdout.trim();
}

const dpapiBackend = {
  name: 'win-dpapi',
  protect: (plaintext, provider) => runDpapi('protect', plaintext, provider),
  unprotect: (ciphertext, provider) => runDpapi('unprotect', ciphertext, provider)
};

function setKey(directory, provider, apiKey, { backend = dpapiBackend, now = Date.now, allowCustom = false } = {}) {
  const file = secretFilePath(directory, provider, { allowCustom });
  const cleanKey = validateApiKey(apiKey);
  if (!backend || typeof backend.protect !== 'function' || typeof backend.unprotect !== 'function') {
    throw new Error('缺少可用的加密后端，拒绝明文保存密钥');
  }
  const cipher = backend.protect(cleanKey, provider);
  if (typeof cipher !== 'string' || !cipher || cipher.includes(cleanKey)) {
    throw new Error('加密后端未能保护密钥，拒绝写入');
  }
  const envelope = {
    version: 1,
    provider,
    backend: backend.name || 'custom',
    masked: maskKey(cleanKey),
    cipher,
    updatedAt: now()
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return { stored: true, provider, backend: envelope.backend, masked: envelope.masked };
}

function getKey(directory, provider, { backend = dpapiBackend, allowCustom = false } = {}) {
  const file = secretFilePath(directory, provider, { allowCustom });
  if (!fs.existsSync(file)) return null;
  let envelope;
  try {
    envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error('密钥存储文件损坏');
  }
  if (!envelope || envelope.version !== 1 || envelope.provider !== provider || typeof envelope.cipher !== 'string') {
    throw new Error('密钥存储结构无效');
  }
  if (!backend || typeof backend.unprotect !== 'function') {
    throw new Error('缺少解密后端');
  }
  const plain = backend.unprotect(envelope.cipher, provider);
  return validateApiKey(plain);
}

function keyStatus(directory, provider, { allowCustom = false } = {}) {
  const file = secretFilePath(directory, provider, { allowCustom });
  if (!fs.existsSync(file)) {
    return { configured: false, provider, backend: null, masked: null, updatedAt: null };
  }
  try {
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      configured: Boolean(envelope && envelope.version === 1 && envelope.provider === provider && typeof envelope.cipher === 'string'),
      provider,
      backend: envelope?.backend || null,
      masked: envelope?.masked || null,
      updatedAt: envelope?.updatedAt || null
    };
  } catch {
    return { configured: false, provider, backend: null, masked: null, updatedAt: null, corrupted: true };
  }
}

function deleteKey(directory, provider, { allowCustom = false } = {}) {
  const file = secretFilePath(directory, provider, { allowCustom });
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

// Import an API key directly from a local text file into encrypted storage
// without ever printing or returning the plaintext key. Optionally wipes & deletes source file.
function importKeyFromFile(directory, provider, sourceFile, {
  deleteSource = false, backend = dpapiBackend, now = Date.now, allowCustom = false
} = {}) {
  if (typeof sourceFile !== 'string' || !path.isAbsolute(sourceFile)) {
    throw new Error('源密钥文件必须为绝对路径');
  }
  if (!fs.existsSync(sourceFile)) {
    throw new Error('未找到源密钥文件');
  }
  const raw = fs.readFileSync(sourceFile, 'utf8').replace(/^\uFEFF/, '').trim();
  // Support either bare key or KEY=... single-line text file.
  const firstLine = raw.split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  const extracted = firstLine.includes('=') ? firstLine.slice(firstLine.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '') : firstLine;
  const saved = setKey(directory, provider, extracted, { backend, now, allowCustom });
  let deletedSource = false;
  if (deleteSource) {
    try {
      const stat = fs.statSync(sourceFile);
      if (stat.isFile() && stat.size > 0 && stat.size <= 4096) {
        fs.writeFileSync(sourceFile, Buffer.alloc(stat.size, 0));
      }
      fs.unlinkSync(sourceFile);
      deletedSource = !fs.existsSync(sourceFile);
    } catch {
      deletedSource = false;
    }
  }
  return { ...saved, deletedSource };
}

module.exports = {
  ALLOWED_PROVIDERS,
  secretFilePath,
  maskKey,
  validateApiKey,
  dpapiBackend,
  setKey,
  getKey,
  keyStatus,
  deleteKey,
  importKeyFromFile
};
