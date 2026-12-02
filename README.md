# 81Mailer

81Mailer is a bulk emailing tool that sends personalised emails via the Resend API. Compose once with `{{name}}`-style variables, load recipients from CSV, and send each contact an individual email with live progress.

## Features

- **Password protected** — the whole tool is locked behind an admin password; enforcement is server-side, not just hidden in the UI.
- **Switchable sender** — from **Settings**, change which **domain** you send from and which **Resend API key** is used. Save multiple sender profiles, switch the active one instantly. Keys are stored **encrypted** server-side and never sent back to the browser.
- Bulk personalised sending via the Resend API, with optional attachments, CC, reply-to, HTML/text, and per-recipient `{{variables}}`.
- Live analytics: audit trail + delivery/open/click/bounce KPIs from Resend webhooks.

## Installation

Clone the repository:
```bash
git clone https://github.com/johnlivingprooff/MyGMailer.git
cd MyGMailer
npm install
```

## Configuration (`.env`)

```bash
DATABASE_URL=postgresql://user:pass@host:5432/neondb?sslmode=require
RESEND_API_KEY=re_xxxxxxxxx        # optional once you add a sender profile in Settings
MAIL_FROM=hello@yourdomain.org     # optional once you add a sender profile in Settings
RESEND_WEBHOOK_SECRET=whsec_xxxxxxxxx   # optional, but required for verified delivery/open/click events

APP_PASSWORD=change-me-please      # admin password for the tool; see below
```

- `DATABASE_URL` points at Postgres (Neon works out of the box). `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE` also work when no URL is set.
- Tables (`batches`, `messages`, `events`, `sender_profiles`) are auto-created on boot. The server **refuses to start** if Postgres is unreachable.
- Resend webhook endpoint: `POST /api/webhooks/resend` — subscribe it to `email.sent/delivered/bounced/complained/opened/clicked/failed` in the Resend dashboard for bounce/open/click analytics. This endpoint is **not** behind the password (Resend can't log in); it is protected by webhook signature verification when `RESEND_WEBHOOK_SECRET` is set.

## Password protection

Everything except `POST /api/auth/login`, `GET /api/auth/session`, `POST /api/auth/logout`, `POST /api/webhooks/resend`, and a minimal `GET /api/health` requires an authenticated session. A logged-out browser sees a lock screen.

- Set `APP_PASSWORD` in `.env`. It is compared in constant time and the stored copy is salted + hashed.
- If `APP_PASSWORD` is **not** set, a strong random password is generated on first boot and printed **once** to the server console; it is stored salted + hashed. Change it anytime by setting `APP_PASSWORD` and restarting.
- Sessions are signed, `httpOnly`, `sameSite=strict` cookies (7-day expiry). Failed logins are rate-limited per IP.
- Private auth state (session signing secret, password hash, encryption key) lives in **`.auth.json`** (mode `0600`, gitignored). Keep it out of version control. Set `AUTH_STATE_FILE` to relocate it; set `COOKIE_SECURE=1` when serving over HTTPS.
- There is also a **Log out** button.

## Switching sender (domain + Resend API key)

Open **Settings**. Add a sender profile: a **name**, a **From address** on a domain you verify in Resend, and that account's **Resend API key** (`re_…`). Then:

- **Activate** a profile to make it the active sender for `/api/send-email`, `/api/send-bulk`, `/api/verify` and `/api/health`. New sends immediately use that profile's domain and key — no `.env` edit, no restart.
- **Verify** checks the key works and that the From domain is `verified` in that Resend account, without activating it.
- **Edit** changes name / From / key; leave the key field blank to keep the saved key.
- **Delete** removes the key; an active profile falls back to another saved profile, else to `RESEND_API_KEY` + `MAIL_FROM` in `.env`.

Keys are encrypted at rest (AES-256-GCM) with a server-side key from `.auth.json`, and only a mask (e.g. `re_••••ABCD`) is returned. Until you save and activate a profile, sending uses `RESEND_API_KEY` + `MAIL_FROM` from `.env`. Everything else — composing, recipients, attachments, personalisation, analytics — is unchanged.

### Settings API (all password-protected)

```
GET    /api/settings/profiles                 -> { active, profiles, fallback }
POST   /api/settings/profiles                 { name, mailFrom, apiKey }
PUT    /api/settings/profiles/:id             { name?, mailFrom?, apiKey? }
DELETE /api/settings/profiles/:id
POST   /api/settings/profiles/:id/activate
POST   /api/settings/profiles/:id/verify
```
