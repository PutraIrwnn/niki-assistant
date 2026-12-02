# Niki Assistant

[![CI](https://github.com/PutraIrwnn/niki-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/PutraIrwnn/niki-assistant/actions/workflows/ci.yml)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![License: ISC](https://img.shields.io/badge/license-ISC-blue)

Personal WhatsApp AI Assistant powered by **@whiskeysockets/baileys**, **Google Gemini (`@google/genai`)**, and **MySQL** — built for college schedule management, deadline reminders, multimodal document reading, expense tracking, voice note replies, and extensible dynamic skills.

---

## Architecture

```mermaid
flowchart TD
    WA[WhatsApp Bot<br/>Baileys Socket] --> MH[messageHandler.js<br/>Owner / Guest Gate & Utility Commands]
    PWA[Optional Primary WA Watcher<br/>Read-Only Linked Device] --> PIM[PrimaryInboxMonitorService]
    MH --> OR[NikiOrchestrator<br/>Gemini Tool-Calling + Confirmation Gate]
    OR --> DB[(MySQL + Material Vault)]
    OR --> DYN[SkillManagerService<br/>Hermes Dynamic Skills]
    OR --> TTS[Gemini 3.8 TTS + FFmpeg<br/>Opus PTT Voice Notes]
    OR --> GCAL[GoogleCalendarService<br/>API v3 or .ics Export]
    OR --> FT[FocusTimerService<br/>Pomodoro Alerts]
    OR --> WR[WeeklyRecapImageService<br/>SVG + Sharp PNG Card]
    SCH[NikiScheduler<br/>Proactive Cron / Tick] --> WA
    SCH --> WR
```

---

## Features

| Category | Capabilities |
| :--- | :--- |
| **Academic & KRS** | Class schedule, single/batch KRS import (`batch_add_courses`), schedule overrides, conflict detection, attendance logging |
| **Tasks & Reminders** | Natural language tasks & personal reminders, 2-phase confirmation for destructive edits, swipe-reply snooze/done |
| **Multimodal Reading** | Read & summarize PDFs, images, KRS tables, screenshots, and web links via Gemini |
| **Voice Note Replies** | Convert Niki replies into WhatsApp PTT (`audio/ogg; codecs=opus`) on demand via Gemini 3.8 TTS + FFmpeg |
| **Visual Weekly Recap** | Dark-mode PNG summary card (tasks, expenses, attendance) via scheduled weekly tick, `!rekap`, or chat prompt |
| **Focus / Pomodoro** | Interactive `focus_timer` sessions (`25/5` default) with automatic WhatsApp ping on completion |
| **Google Calendar** | Direct Google Calendar API v3 sync (Service Account or OAuth2) with zero-config `.ics` attachment fallback |
| **Expense & Memory** | Receipt OCR / chat expense logging (`Rp`), summaries, and long-term personal memory facts |
| **Dynamic Skills** | Hermes-style runtime JS skills (`storage/skills/`) created & executed safely without core restarts |
| **Multi-User & Watcher** | Isolated Partner/Guest allowlist (`AccessControlService`) + optional passive primary WA inbox monitor |
| **Utility Commands** | `!s` / `!smute` sound stickers, `!tt`, `!ytmp3`, `!ytmp4`, `!imagine`, `!cuaca`, `!berita`, `!kurs`, `!status`, `!rekap` |

---

## Prerequisites

- **Node.js** `>= 20` (tested on Node 22)
- **MySQL / MariaDB** `>= 8.0`
- **FFmpeg** installed on `PATH` (required for voice notes and animated/audio stickers)
- **Google Gemini API Key** (`GEMINI_API_KEY`)

---

## Quick Start

1. **Clone & install dependencies**
   ```bash
   git clone https://github.com/PutraIrwnn/niki-assistant.git
   cd niki-assistant
   npm install
   ```

2. **Initialize database**
   ```bash
   mysql -u root -p < init_assistant.sql
   ```

3. **Configure environment**
   ```bash
   cp .env.example .env
   ```
   Fill in `DB_*`, `GEMINI_API_KEY`, and `OWNER_JID` (your WhatsApp number, e.g. `6281234567890`).

4. **Run the bot**
   ```bash
   npm start
   ```
   Scan the QR code printed in your terminal from WhatsApp (`Linked Devices`).

5. **Run tests**
   ```bash
   npm test
   ```

---

## Environment Variables (`.env`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME`, `DB_SSL` | `127.0.0.1`, `3306`, `wa_bot_db` | MySQL connection settings |
| `GEMINI_API_KEY` | — | Google Gemini API key |
| `GEMINI_MODELS` | `gemini-4-hydrogen,...` | Optional comma-separated model fallback priority |
| `OWNER_JID` | — | Owner WhatsApp phone number (`628...`) |
| `TIMEZONE` | `Asia/Jakarta` | Assistant timezone |
| `PORTAL_ABSEN_URL` | `https://sipt2.ubpkarawang.ac.id/apps` | Campus attendance portal link |
| `WEATHER_CITY`, `WEATHER_LAT`, `WEATHER_LON` | `Karawang` | Default city & coordinates for proactive weather updates |
| `GEMINI_TTS_MODEL`, `GEMINI_TTS_VOICE` | `gemini-3.8-flash-tts`, `Kore` | Model & voice for Gemini TTS replies |
| `ENABLE_SELF_UPGRADE` | `false` | Opt-in gate for core code self-patching (`false` recommended) |
| `ENABLE_SELF_RESTART`, `PM2_APP_NAME` | `true`, `niki` | PM2 restart hook used only when `ENABLE_SELF_UPGRADE=true` |
| `ENABLE_PRIMARY_WATCHER` | `false` | Optional passive linked-device listener on primary WA |
| `PRIMARY_AUTH_MODE`, `PRIMARY_PAIRING_PHONE` | `pairing`, — | Pairing code or `qr` (`node scripts/pair-primary.js`) |
| `GOOGLE_CALENDAR_ID`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALENDAR_REFRESH_TOKEN` | `primary`, blank | Optional Google Calendar API credentials (defaults to `.ics` export) |

---

## Deployment

### PM2 (VPS / Linux)

```bash
pm2 start ecosystem.config.js
pm2 save
```

Subsequent updates:

```bash
chmod +x deploy.sh
./deploy.sh
```

### Docker

```bash
docker build -t niki-assistant .
docker run -d --name niki-assistant --env-file .env \
  -v $(pwd)/auth_info_baileys:/app/auth_info_baileys \
  -v $(pwd)/storage:/app/storage \
  niki-assistant
```

---

## Security & Safety Notices

> [!WARNING]
> **Self-Upgrade Gate (`ENABLE_SELF_UPGRADE`)**: Core self-patching (`SelfUpgradeService`), npm installation from chat, and rollback tools are **disabled by default (`false`)**. Only enable `ENABLE_SELF_UPGRADE=true` on a private, owner-only server where `OWNER_JID` is strictly locked to your personal number.

> [!CAUTION]
> **Primary WA Passive Watcher (`ENABLE_PRIMARY_WATCHER`)**: Linking your primary WhatsApp number to an unofficial Baileys client can trigger session logouts or rate-limit/ban risk under WhatsApp Terms of Service, and messages matching the pre-filter are forwarded to Gemini for classification. Keep `ENABLE_PRIMARY_WATCHER=false` unless you explicitly accept those risks and protect `auth_info_primary/`.

---

## License

[ISC](LICENSE)
