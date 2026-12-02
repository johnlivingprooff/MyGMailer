// auth.js — password gate, signed sessions, and encryption for stored API keys.
//
// State lives in .auth.json (gitignored, chmod 600). If APP_PASSWORD is not set
// in .env, a strong random password is generated on first boot and printed once
// to the server console. The same file holds the session signing secret so
// sessions survive restarts, and the AES key used to encrypt Resend API keys at
// rest in Postgres.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const STATE_FILE = process.env.AUTH_STATE_FILE || path.join(__dirname, '.auth.json');
const COOKIE_NAME = 'mailer_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  try { fs.chmodSync(STATE_FILE, 0o600); } catch { /* best effort */ }
}

const state = readState();
if (!state.secret) {
  state.secret = crypto.randomBytes(32).toString('hex');
  writeState(state);
}
const secret = state.secret;

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

// APP_PASSWORD always wins; otherwise keep the generated hash across restarts.
if (process.env.APP_PASSWORD) {
  const salt = state.salt || crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(process.env.APP_PASSWORD, salt);
  if (state.salt !== salt || state.hash !== hash) {
    state.salt = salt;
    state.hash = hash;
    writeState(state);
  }
} else if (!state.salt || !state.hash) {
  const password = crypto.randomBytes(6).toString('base64url');
  state.salt = crypto.randomBytes(16).toString('hex');
  state.hash = hashPassword(password, state.salt);
  writeState(state);
  console.log('\n====================================================================');
  console.log(' 81Mailer is password protected. Your admin password is: ' + password);
  console.log(' Save it now — it is only shown once.');
  console.log(' Set APP_PASSWORD in .env to choose your own password instead.');
  console.log('====================================================================\n');
}

function checkPassword(password) {
  if (!state.salt || !state.hash || password === undefined || password === null) return false;
  const actual = Buffer.from(hashPassword(password, state.salt), 'hex');
  const expected = Buffer.from(state.hash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || payload.v !== 1 || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function sessionCookie(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === COOKIE_NAME) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function isAuthenticated(req) {
  return Boolean(verify(sessionCookie(req)));
}

const cookieOpts = {
  httpOnly: true,
  sameSite: 'strict',
  secure: process.env.COOKIE_SECURE === '1',
  path: '/',
};

function setSession(res) {
  res.cookie(COOKIE_NAME, sign({ v: 1, exp: Date.now() + SESSION_TTL_MS }), {
    ...cookieOpts,
    maxAge: SESSION_TTL_MS,
  });
}

function clearSession(res) {
  res.clearCookie(COOKIE_NAME, cookieOpts);
}

// AES-256-GCM keeps API keys unreadable in the database / backups.
const encKey = crypto.createHash('sha256').update(secret + ':resend-api-keys').digest();

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const out = Buffer.concat([cipher.update(String(text || ''), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), out.toString('base64url')].join('.');
}

function decrypt(blob) {
  try {
    const [version, iv, tag, data] = String(blob || '').split('.');
    if (version !== 'v1' || !iv || !tag || !data) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function maskKey(key) {
  const k = String(key || '');
  if (!k) return '';
  return k.length <= 8 ? '••••' : `${k.slice(0, 3)}••••${k.slice(-4)}`;
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_MS,
  checkPassword,
  isAuthenticated,
  setSession,
  clearSession,
  encrypt,
  decrypt,
  maskKey,
};
