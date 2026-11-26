# Niki Assistant (WhatsApp Personal Assistant)

Standalone WhatsApp personal assistant powered by Baileys, Gemini AI, and MySQL/MariaDB.

## Features
- Conversational owner-DM assistant (schedules, tasks, attendance, personal reminders, long-term memory, daily expense tracking, material vault, voice notes, web search & link reader)
- Proactive daily briefing, class attendance alerts, weekly recap, and Karawang morning/afternoon/evening weather alerts
- Utility commands (`!s`/`!sticker`, `!tt`, `!ytmp3`, `!ytmp4`, `!ai`, `!imagine`, `!google`, `!wiki`, `!berita`, `!cuaca`, `!kurs`, `!hargaemas`, `!jadwalbola`, `!ping`, `!menu`, `!info`)

## Setup
```bash
cp .env.example .env
# Fill DB credentials, GEMINI_API_KEY, and OWNER_JID
mysql -u root wa_bot_db < init_assistant.sql
npm install
npm start
```

## Tests
```bash
npm test
```
