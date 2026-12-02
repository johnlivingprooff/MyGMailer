// server.js - 81Mailer bulk mailer backend (Resend API)
const express = require('express');
const { Resend } = require('resend');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
// Load .env from the project root regardless of where the server was started
// from (e.g. after renaming the directory).
require('dotenv').config({ path: path.join(__dirname, '.env') });
const db = require('./db'); // Postgres audit store (batches, messages, events)
const auth = require('./auth'); // password gate + encrypted sender keys

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
// `verify` stashes the exact raw bytes so Svix webhook signatures can be checked.
app.use(express.json({ limit: '30mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ limit: '30mb', extended: true }));

// ---- Helpers ----
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolve the active sender on every request so domain/key switches made in
// Settings take effect immediately — no .env edits and no server restart.
const FALLBACK_FROM = 'hello@eiteone.org';

async function getActiveConfig() {
  const profile = await db.getActiveSenderProfile();
  if (profile && profile.apiKey && profile.mailFrom) {
    return {
      id: profile.id,
      name: profile.name,
      apiKey: profile.apiKey,
      mailFrom: profile.mailFrom,
    };
  }
  // Backwards compatible: use .env until a profile is saved/activated.
  return {
    id: null,
    name: 'Environment (.env)',
    apiKey: process.env.RESEND_API_KEY || '',
    mailFrom: process.env.MAIL_FROM || '',
  };
}

function getResend(apiKey) {
  return new Resend(apiKey || '');
}

function getFrom(fromName, mailFrom) {
  const addr = mailFrom || process.env.MAIL_FROM || FALLBACK_FROM;
  return fromName ? `"${fromName}" <${addr}>` : addr;
}

function domainOf(address) {
  return String(address || '').split('@')[1]?.toLowerCase() || '';
}

// domains.list() entries look like { name, status }. 'verified' means the
// domain is ready to send in that particular Resend account.
function domainStatus(domains, address) {
  const name = domainOf(address);
  const found = (domains || []).find((d) => String(d?.name || '').toLowerCase() === name);
  return found?.status || null;
}

// "a@x.com, b@y.com" -> ["a@x.com", "b@y.com"]
function parseAddressList(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : String(input).split(/[,;\n]/);
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const email = String(raw || '').trim().replace(/^<|>$/g, '');
    if (!EMAIL_RE.test(email)) continue;
    const k = email.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(email);
  }
  return out;
}

// ---- Attachments (Resend: same files sent with every email) ----
// Expected shape from the client: [{ filename, content (base64), contentType? }]
// Limits keep us under Resend's ~40MB/email cap and avoid huge JSON bodies.
const MAX_ATTACHMENTS = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB per file (decoded)
const MAX_TOTAL_BYTES = 20 * 1024 * 1024; // 20MB total (decoded)

function parseAttachments(input) {
  if (input === undefined || input === null || input === '') return { attachments: [], totalBytes: 0 };
  if (!Array.isArray(input)) throw new Error('attachments must be an array of { filename, content }');
  if (input.length > MAX_ATTACHMENTS) {
    throw new Error(`Too many attachments (${input.length}). Max ${MAX_ATTACHMENTS} files per send.`);
  }
  const attachments = [];
  let totalBytes = 0;
  for (const [idx, file] of input.entries()) {
    const filename = String(file?.filename || '').trim().replace(/[\\/]+/g, '_').slice(0, 255);
    if (!filename) throw new Error(`Attachment #${idx + 1}: filename is required`);
    let content = String(file?.content || '');
    if (!content) throw new Error(`Attachment "${filename}": content is empty`);
    // Accept full data URLs ("data:application/pdf;base64,....") or raw base64.
    const b64 = content.includes(',') && content.includes(';base64') ? content.split(',').pop() : content;
    const clean = b64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=_-]+$/.test(clean)) {
      throw new Error(`Attachment "${filename}": content must be base64-encoded`);
    }
    let byteLen;
    try {
      byteLen = Buffer.from(clean, 'base64').length;
    } catch {
      throw new Error(`Attachment "${filename}": content is not valid base64`);
    }
    if (byteLen === 0) throw new Error(`Attachment "${filename}": content is empty`);
    if (byteLen > MAX_FILE_BYTES) {
      throw new Error(
        `Attachment "${filename}" is ${(byteLen / 1024 / 1024).toFixed(1)}MB — max ${(MAX_FILE_BYTES / 1024 / 1024).toFixed(0)}MB per file`
      );
    }
    totalBytes += byteLen;
    attachments.push({
      filename,
      content: clean,
      ...(file?.contentType ? { contentType: String(file.contentType).slice(0, 127) } : {}),
    });
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error(
      `Attachments total ${(totalBytes / 1024 / 1024).toFixed(1)}MB — max ${(MAX_TOTAL_BYTES / 1024 / 1024).toFixed(0)}MB per send`
    );
  }
  return { attachments, totalBytes };
}

// Replace {{key}} placeholders with recipient vars (case-insensitive keys).
// e.g. "Hi {{name}}" + { name: 'Ada', email: '...' } -> "Hi Ada"
function renderTemplate(str = '', vars = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(vars)) lower[String(k).toLowerCase()] = v ?? '';
  return String(str).replace(/{{\s*([\w.-]+)\s*}}/g, (_, key) => {
    const val = lower[String(key).toLowerCase()];
    return val !== undefined ? String(val) : '';
  });
}

// ---- Password gate ----
// The UI is a convenience; enforcement lives here so nobody can send mail or
// change sender settings by calling the API directly.
const PUBLIC_API = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/session',
  '/api/webhooks/resend', // Resend cannot present a browser session
  '/api/health',
]);

app.use('/api', (req, res, next) => {
  const pathname = req.originalUrl.split('?')[0];
  if (PUBLIC_API.has(pathname) || auth.isAuthenticated(req)) return next();
  return res.status(401).json({ success: false, code: 'UNAUTHORIZED', message: 'Password required' });
});

// Simple per-IP throttle against password guessing.
const loginAttempts = new Map();
function loginThrottled(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip) || { count: 0, until: 0 };
  if (rec.until > now) return true;
  if (rec.count >= 10) {
    rec.until = now + 15 * 60 * 1000;
    rec.count = 0;
    loginAttempts.set(ip, rec);
    return true;
  }
  return false;
}
function noteFailedLogin(ip) {
  const rec = loginAttempts.get(ip) || { count: 0, until: 0 };
  rec.count += 1;
  loginAttempts.set(ip, rec);
}

app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (loginThrottled(ip)) {
    return res.status(429).json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' });
  }
  const password = req.body?.password;
  if (!auth.checkPassword(password)) {
    noteFailedLogin(ip);
    return res.status(401).json({ success: false, message: 'Incorrect password' });
  }
  loginAttempts.delete(ip);
  auth.setSession(res);
  res.json({ success: true });
});

app.post('/api/auth/logout', (req, res) => {
  auth.clearSession(res);
  res.json({ success: true });
});

app.get('/api/auth/session', (req, res) => {
  res.json({ authenticated: auth.isAuthenticated(req) });
});

// ---- Audit trail: Postgres via db.js (batches, messages, webhook events). ----
// Tables are auto-created on boot; the server refuses to start if Postgres
// is unreachable (fail fast — a silent fallback would diverge from reality).

// Verify Resend (Svix) webhook signatures without extra deps.
// Unsigned requests are accepted only when no secret is configured (local dev).
function verifySvix(req) {
  const secret = process.env.RESEND_WEBHOOK_SECRET || '';
  if (!secret) return { ok: true, unverified: true };
  const id = req.header('svix-id');
  const ts = req.header('svix-timestamp');
  const sig = req.header('svix-signature');
  if (!id || !ts || !sig) return { ok: false, reason: 'missing svix-id / svix-timestamp / svix-signature headers' };
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(Math.floor(Date.now() / 1000) - t) > 300) {
    return { ok: false, reason: 'stale timestamp (replay protection)' };
  }
  let key;
  try {
    key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
    if (!key.length) throw new Error('empty');
  } catch {
    return { ok: false, reason: 'RESEND_WEBHOOK_SECRET is not valid base64' };
  }
  const raw = req.rawBody != null ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64');
  const ok = String(sig).split(' ').some((s) => {
    const v = s.startsWith('v1,') ? s.slice(3) : s;
    try { return crypto.timingSafeEqual(Buffer.from(v), Buffer.from(expected)); }
    catch { return false; }
  });
  return ok ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

// ---- Health / config ----
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/health', async (req, res) => {
  try {
    const cfg = await getActiveConfig();
    res.json({
      ok: true,
      service: '81Mailer bulk mailer',
      provider: 'resend',
      sender: cfg.mailFrom || null,
      profile: cfg.name,
      profileId: cfg.id,
      configured: Boolean(cfg.apiKey && cfg.mailFrom),
    });
  } catch (err) {
    res.status(500).json({ ok: false, service: '81Mailer bulk mailer', message: err.message });
  }
});

app.get('/api/verify', async (req, res) => {
  let cfg;
  try {
    cfg = await getActiveConfig();
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Could not read sender settings: ' + err.message });
  }
  if (!cfg.apiKey) {
    return res.status(500).json({
      success: false,
      message: cfg.id ? 'Active sender profile has no API key' : 'RESEND_API_KEY not set in .env and no sender profile is active',
    });
  }
  if (!cfg.mailFrom) {
    return res.status(500).json({ success: false, message: 'Add a From address in Settings' });
  }
  try {
    const { data, error } = await getResend(cfg.apiKey).domains.list();
    if (error) throw new Error(error.message || JSON.stringify(error));
    const status = domainStatus(data?.data || data, cfg.mailFrom);
    const domainNote = status
      ? status === 'verified'
        ? ` Domain ${domainOf(cfg.mailFrom)} is verified.`
        : ` Domain ${domainOf(cfg.mailFrom)} status: ${status}.`
      : ` Domain ${domainOf(cfg.mailFrom)} not found in that account.`;
    res.json({
      success: true,
      sender: cfg.mailFrom,
      profile: cfg.name,
      message: `Resend ready (${cfg.name}), sending as ${cfg.mailFrom}.${domainNote}`,
    });
  } catch (err) {
    console.error('Resend verify failed:', err);
    res.status(500).json({
      success: false,
      message: 'Resend verification failed. Check the active API key + verified domain. ' + (err.message || err),
    });
  }
});

// ---- Sender settings (password protected by the guard above) ----

function cleanProfileInput(body, partial = false) {
  const out = {};
  if (!partial || body.name !== undefined) out.name = String(body.name || '').trim().slice(0, 80);
  if (!partial || body.mailFrom !== undefined) out.mailFrom = String(body.mailFrom || '').trim().toLowerCase();
  if (body.apiKey !== undefined) out.apiKey = String(body.apiKey || '').trim();
  return out;
}

function validateProfileInput(input, partial = false) {
  if (!partial || input.name !== undefined) {
    if (!input.name) return 'Profile name is required';
  }
  if (!partial || input.mailFrom !== undefined) {
    if (!EMAIL_RE.test(input.mailFrom || '')) return 'From address must be a valid email (e.g. hello@yourdomain.com)';
  }
  if (input.apiKey && !/^re_\S+$/.test(input.apiKey)) {
    return 'API key should look like re_xxxxxxxx (Resend secret key)';
  }
  return null;
}

app.get('/api/settings/profiles', async (req, res) => {
  try {
    const profiles = await db.listSenderProfiles();
    res.json({
      ok: true,
      active: db.publicProfile(profiles.find((p) => p.isActive) || null),
      profiles: profiles.map(db.publicProfile),
      fallback: {
        apiKeyConfigured: Boolean(process.env.RESEND_API_KEY),
        mailFrom: process.env.MAIL_FROM || null,
        used: !profiles.some((p) => p.isActive),
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Could not load sender profiles: ' + err.message });
  }
});

app.post('/api/settings/profiles', async (req, res) => {
  const input = cleanProfileInput(req.body || {});
  const invalid = validateProfileInput(input);
  if (invalid) return res.status(400).json({ ok: false, message: invalid });
  if (!input.apiKey) return res.status(400).json({ ok: false, message: 'API key is required' });
  try {
    const created = await db.createSenderProfile(input);
    res.json({ ok: true, profile: db.publicProfile(created) });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Could not save sender profile: ' + err.message });
  }
});

app.put('/api/settings/profiles/:id', async (req, res) => {
  const input = cleanProfileInput(req.body || {}, true);
  const invalid = validateProfileInput(input, true);
  if (invalid) return res.status(400).json({ ok: false, message: invalid });
  try {
    const updated = await db.updateSenderProfile(req.params.id, input);
    if (!updated) return res.status(404).json({ ok: false, message: 'Sender profile not found' });
    res.json({ ok: true, profile: db.publicProfile(updated) });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Could not update sender profile: ' + err.message });
  }
});

app.delete('/api/settings/profiles/:id', async (req, res) => {
  try {
    const result = await db.deleteSenderProfile(req.params.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return res.status(404).json({ ok: false, message: err.message });
    res.status(500).json({ ok: false, message: 'Could not delete sender profile: ' + err.message });
  }
});

app.post('/api/settings/profiles/:id/activate', async (req, res) => {
  try {
    const active = await db.setActiveSenderProfile(req.params.id);
    res.json({ ok: true, profile: db.publicProfile(active) });
  } catch (err) {
    if (err.code === 'NOT_FOUND') return res.status(404).json({ ok: false, message: err.message });
    res.status(500).json({ ok: false, message: 'Could not activate sender profile: ' + err.message });
  }
});

// Verify a specific profile without activating it (safe: key never echoed).
app.post('/api/settings/profiles/:id/verify', async (req, res) => {
  try {
    const profile = await db.getSenderProfile(req.params.id);
    if (!profile) return res.status(404).json({ ok: false, message: 'Sender profile not found' });
    if (!profile.apiKey) return res.json({ ok: true, success: false, message: 'Profile has no API key' });
    const { data, error } = await getResend(profile.apiKey).domains.list();
    if (error) {
      return res.json({ ok: true, success: false, message: error.message || JSON.stringify(error) });
    }
    const status = domainStatus(data?.data || data, profile.mailFrom);
    if (status === 'verified') {
      return res.json({ ok: true, success: true, message: `API key works — ${domainOf(profile.mailFrom)} is verified in this account` });
    }
    return res.json({
      ok: true,
      success: false,
      message: status
        ? `API key works, but ${domainOf(profile.mailFrom)} status is "${status}" — verify it in Resend first`
        : `API key works, but ${domainOf(profile.mailFrom)} is not listed in this account`,
    });
  } catch (err) {
    res.json({ ok: true, success: false, message: 'Verification failed: ' + (err.message || err) });
  }
});

// ---- Single email (kept for backwards compat) ----
app.post('/api/send-email', async (req, res) => {
  const { name, email, subject, message, cc, attachments: rawAttachments } = req.body;
  if (!subject || !message || !email) {
    return res.status(400).json({ success: false, message: 'email, subject and message are required' });
  }
  let cfg;
  try {
    cfg = await getActiveConfig();
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Could not read sender settings: ' + err.message });
  }
  if (!cfg.apiKey || !cfg.mailFrom) {
    return res.status(500).json({ success: false, message: 'No active sender — set an API key and From address in Settings' });
  }
  const ccList = parseAddressList(cc);
  let attachments = [];
  try {
    ({ attachments } = parseAttachments(rawAttachments));
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }
  try {
    const from = getFrom(undefined, cfg.mailFrom);
    const { data: resendData, error } = await getResend(cfg.apiKey).emails.send({
      from,
      replyTo: email,
      to: cfg.mailFrom,
      ...(ccList.length ? { cc: ccList } : {}),
      subject,
      text: `From: ${name || 'Unknown'} <${email}>\n\n${message}`,
      ...(attachments.length ? { attachments } : {}),
    });
    if (error) throw new Error(error.message || JSON.stringify(error));
    try {
      await db.recordBatch({
        id: crypto.randomUUID(),
        kind: 'single',
        createdAt: new Date().toISOString(),
        subject,
        from,
        fromName: null,
        replyTo: email,
        cc: ccList,
        counts: { total: 1, sent: 1, failed: 0 },
        attachments: attachments.map((a) => ({ filename: a.filename, size: Buffer.from(a.content, 'base64').length })),
        messages: [{ email: cfg.mailFrom, name: name || null, status: 'sent', initial: 'sent', resendId: resendData?.id || null, error: null }],
      });
    } catch (dbErr) {
      console.error('Audit write failed (email was sent):', dbErr.message);
    }
    res.json({ success: true, message: 'Email sent successfully' });
  } catch (err) {
    console.error('Email sending failed:', err);
    res.status(500).json({ success: false, message: 'Failed to send email: ' + (err.message || err) });
  }
});

// ---- Bulk send ----
// Body: {
//   recipients: [{ email, name?, ...customVars }] | ["a@x.com", ...],
//   subject: "Hello {{name}}",
//   text: "Hi {{name}} ..." (optional if html given),
//   html: "<p>Hi {{name}}</p>" (optional),
//   fromName: "Acme" (optional),
//   replyTo: "optional@x.com" (optional),
//   cc: ["cc@x.com"] or "cc@x.com, other@y.com" (optional, applied to every email),
//   attachments: [{ filename, content (base64), contentType? }] (optional, same files for every recipient),
//   delayMs: 500 (optional, default 500 - Resend is fast, small delay is polite)
// }
app.post('/api/send-bulk', async (req, res) => {
  let { recipients, subject, text, html, fromName, replyTo, cc, delayMs, attachments: rawAttachments } = req.body;

  let cfg;
  try {
    cfg = await getActiveConfig();
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Could not read sender settings: ' + err.message });
  }
  if (!cfg.apiKey || !cfg.mailFrom) {
    return res.status(500).json({
      success: false,
      message: 'No active sender — add an API key and From address in Settings (or set RESEND_API_KEY/MAIL_FROM in .env)',
    });
  }
  if (!subject) return res.status(400).json({ success: false, message: 'subject is required' });
  if (!text && !html) return res.status(400).json({ success: false, message: 'Provide a plain-text body and/or HTML body' });
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return res.status(400).json({ success: false, message: 'recipients must be a non-empty array' });
  }
  if (recipients.length > 1000) {
    return res.status(400).json({
      success: false,
      message: `Too many recipients (${recipients.length}). Split into batches of max 1000. Note your Resend plan limits apply (free: 100/day).`,
    });
  }

  // Normalise "a@x.com" -> { email: "a@x.com" }
  recipients = recipients
    .map((r) => (typeof r === 'string' ? { email: r.trim() } : { ...r, email: String(r?.email || '').trim() }))
    .filter((r) => r.email);

  const invalid = recipients.filter((r) => !EMAIL_RE.test(r.email));
  if (invalid.length > 0) {
    return res.status(400).json({
      success: false,
      message: `Invalid email address(es): ${invalid.slice(0, 5).map((r) => r.email).join(', ')}${invalid.length > 5 ? ` (+${invalid.length - 5} more)` : ''}`,
    });
  }

  // Validate CC list (invalid entries rejected loudly so typos don't silently vanish)
  let ccList = [];
  if (cc !== undefined && cc !== null && cc !== '') {
    const rawCc = Array.isArray(cc) ? cc : String(cc).split(/[,;\n]/);
    const bad = rawCc.map((s) => String(s || '').trim()).filter((s) => s && !EMAIL_RE.test(s.replace(/^<|>$/g, '')));
    if (bad.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Invalid CC address(es): ${bad.slice(0, 5).join(', ')}`,
      });
    }
    ccList = parseAddressList(rawCc);
  }

  // De-duplicate recipients (case-insensitive)
  const seen = new Set();
  recipients = recipients.filter((r) => {
    const k = r.email.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // Validate attachments once (same files go to every recipient).
  let attachments = [];
  try {
    ({ attachments } = parseAttachments(rawAttachments));
  } catch (err) {
    return res.status(400).json({ success: false, message: err.message });
  }

  delayMs = Math.max(0, Math.min(Number(delayMs ?? 500) || 0, 60000));

  const resend = getResend(cfg.apiKey);
  const from = getFrom(fromName, cfg.mailFrom);

  const results = [];
  let sent = 0;
  let failed = 0;

  for (let i = 0; i < recipients.length; i++) {
    const rcpt = recipients[i];
    const vars = { email: rcpt.email, ...rcpt };
    const personalSubject = renderTemplate(subject, vars);
    const personalText = text ? renderTemplate(text, vars) : undefined;
    const personalHtml = html ? renderTemplate(html, vars) : undefined;

    try {
      // One API send per recipient so each gets a personalised copy
      // (and failures don't take down the whole batch).
      const { data: resendData, error } = await resend.emails.send({
        from,
        to: rcpt.name ? `"${rcpt.name}" <${rcpt.email}>` : rcpt.email,
        ...(ccList.length ? { cc: ccList } : {}),
        subject: personalSubject,
        ...(personalText ? { text: personalText } : {}),
        ...(personalHtml ? { html: personalHtml } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(attachments.length ? { attachments } : {}),
      });
      if (error) throw new Error(error.message || JSON.stringify(error));
      sent++;
      results.push({ email: rcpt.email, status: 'sent', resendId: resendData?.id || null });
    } catch (err) {
      failed++;
      console.error(`Bulk send failed for ${rcpt.email}:`, err.message);
      results.push({ email: rcpt.email, status: 'failed', resendId: null, error: err.message || String(err) });
      // Resend rate limits come back as 429 — back off extra before continuing.
      if (/429|rate|limit|quota|too many/i.test(err.message || '')) {
        await sleep(10000);
      }
    }

    if (i < recipients.length - 1 && delayMs > 0) await sleep(delayMs);
  }

  const batch = {
    id: crypto.randomUUID(),
    kind: 'bulk',
    createdAt: new Date().toISOString(),
    subject,
    from,
    fromName: fromName || null,
    replyTo: replyTo || null,
    cc: ccList,
    counts: { total: recipients.length, sent, failed },
    attachments: attachments.map((a) => ({ filename: a.filename, size: Buffer.from(a.content, 'base64').length })),
    messages: results.map((r, i) => ({
      email: r.email,
      name: recipients[i]?.name || null,
      status: r.status,
      initial: r.status,
      resendId: r.resendId || null,
      error: r.error || null,
    })),
  };
  try {
    await db.recordBatch(batch);
  } catch (dbErr) {
    console.error('Audit write failed (emails were attempted):', dbErr.message);
  }

  res.json({
    success: failed === 0,
    message: `Bulk send finished: ${sent} sent, ${failed} failed out of ${recipients.length}`,
    summary: { total: recipients.length, sent, failed },
    sendId: batch.id,
    results,
  });
});

// ---- Resend webhook (delivery / bounce / open / click events) ----
// Setup: Resend dashboard → Webhooks → add endpoint:
//   https://<your-host>/api/webhooks/resend
// Subscribe to: email.sent, email.delivered, email.bounced, email.complained,
// email.opened, email.clicked, email.failed. Copy the signing secret into
// RESEND_WEBHOOK_SECRET in .env. Without the secret, events are accepted
// unverified (handy for local dev, not for production).
app.post('/api/webhooks/resend', async (req, res) => {
  const v = verifySvix(req);
  if (!v.ok) return res.status(400).json({ success: false, message: 'Invalid webhook signature: ' + v.reason });
  if (v.unverified) console.warn('Resend webhook accepted WITHOUT signature check (RESEND_WEBHOOK_SECRET not set)');
  const { type, created_at, data } = req.body || {};
  if (!type || !data) return res.status(400).json({ success: false, message: 'Invalid event payload' });
  const svixId = req.header('svix-id') || `${type}:${data.email_id || 'unknown'}:${created_at || Date.now()}`;
  try {
    const result = await db.applyWebhookEvent({ svixId, type, createdAt: created_at || new Date().toISOString(), data });
    res.json({ success: true, ...(result.deduped ? { deduped: true } : result.matched ? {} : { matched: false }) });
  } catch (err) {
    console.error('Webhook store failed:', err.message);
    res.status(500).json({ success: false, message: 'Failed to store event, please retry' });
  }
});

// ---- Analytics APIs (audit trail + Brevo/Mailchimp-style KPIs) ----
app.get('/api/analytics/status', async (req, res) => {
  try {
    const s = await db.getStatus();
    res.json({
      ok: true,
      ...s,
      webhookSecretConfigured: Boolean(process.env.RESEND_WEBHOOK_SECRET),
      webhookEndpoint: '/api/webhooks/resend',
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Analytics unavailable: ' + err.message });
  }
});

app.get('/api/analytics/summary', async (req, res) => {
  const days = Math.max(1, Math.min(Number(req.query.days ?? 30) || 30, 365));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  try {
    const { kpis, series, recentEvents } = await db.getSummary(days);
    res.json({ ok: true, days, since, kpis, series, recentEvents });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Analytics unavailable: ' + err.message });
  }
});

app.get('/api/analytics/sends', async (req, res) => {
  const limit = Math.max(1, Math.min(Number(req.query.limit ?? 25) || 25, 100));
  const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
  try {
    const { total, items } = await db.listSends(limit, offset);
    res.json({ ok: true, total, limit, offset, items });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Analytics unavailable: ' + err.message });
  }
});

app.get('/api/analytics/sends/:id', async (req, res) => {
  try {
    const found = await db.getBatch(req.params.id);
    if (!found) return res.status(404).json({ ok: false, message: 'Send batch not found' });
    res.json({ ok: true, batch: found.batch, engagement: found.engagement });
  } catch (err) {
    res.status(500).json({ ok: false, message: 'Analytics unavailable: ' + err.message });
  }
});

// Serve frontend
app.use(express.static(path.join(__dirname, 'public')));

// Fail fast when Postgres is unreachable — the audit trail is load-bearing.
db.initDb()
  .then(() => app.listen(PORT, () => console.log(`81Mailer bulk mailer running on port ${PORT} via Resend`)))
  .catch((err) => {
    console.error('Postgres unavailable, refusing to start:', err.message);
    console.error('Set DATABASE_URL (or PG* vars) in .env and retry.');
    process.exit(1);
  });
