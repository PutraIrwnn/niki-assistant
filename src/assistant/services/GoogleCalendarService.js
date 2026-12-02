/**
 * GoogleCalendarService: Syncs tasks & reminders directly to Google Calendar API v3
 * (via Service Account RS256 JWT or OAuth2 refresh token) and generates 1-tap .ics files.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const defaultTimeUtil = require('../utils/time');

function base64UrlEncode(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function formatIcsUtc(date) {
    const d = date instanceof Date ? date : new Date(date);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function escapeIcsText(str) {
    return String(str || '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r?\n/g, '\\n');
}

function toIsoWibOffset(date) {
    const d = date instanceof Date ? date : new Date(date);
    const dateStr = defaultTimeUtil.formatDateWib(d);
    const timeStr = defaultTimeUtil.formatTimeWib(d);
    return `${dateStr}T${timeStr}:00+07:00`;
}

class GoogleCalendarService {
    /**
     * @param {Object} [options]
     */
    constructor({
        calendarId = process.env.GOOGLE_CALENDAR_ID || 'primary',
        serviceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
        serviceAccountPath = process.env.GOOGLE_SERVICE_ACCOUNT_PATH || '',
        clientId = process.env.GOOGLE_CLIENT_ID || '',
        clientSecret = process.env.GOOGLE_CLIENT_SECRET || '',
        refreshToken = process.env.GOOGLE_CALENDAR_REFRESH_TOKEN || '',
        fetchImpl = globalThis.fetch,
        timeUtil = defaultTimeUtil
    } = {}) {
        this.calendarId = String(calendarId || 'primary').trim() || 'primary';
        this.serviceAccountJson = serviceAccountJson;
        this.serviceAccountPath = serviceAccountPath;
        this.clientId = clientId;
        this.clientSecret = clientSecret;
        this.refreshToken = refreshToken;
        this.fetchImpl = fetchImpl;
        this.timeUtil = timeUtil;
    }

    _loadServiceAccount() {
        let raw = String(this.serviceAccountJson || '').trim();
        if (!raw && this.serviceAccountPath) {
            try {
                raw = fs.readFileSync(this.serviceAccountPath, 'utf8');
            } catch {
                return null;
            }
        }
        if (!raw) return null;
        try {
            const parsed = JSON.parse(raw);
            return parsed?.client_email && parsed?.private_key ? parsed : null;
        } catch {
            return null;
        }
    }

    isApiConfigured() {
        if (this._loadServiceAccount()) return true;
        return Boolean(this.clientId && this.clientSecret && this.refreshToken);
    }

    async _getAccessToken() {
        if (typeof this.fetchImpl !== 'function') {
            throw new Error('Fetch tidak tersedia.');
        }

        const sa = this._loadServiceAccount();
        if (sa) {
            const nowSec = Math.floor(Date.now() / 1000);
            const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
            const claim = base64UrlEncode(JSON.stringify({
                iss: sa.client_email,
                scope: 'https://www.googleapis.com/auth/calendar.events',
                aud: 'https://oauth2.googleapis.com/token',
                exp: nowSec + 3600,
                iat: nowSec
            }));
            const unsigned = `${header}.${claim}`;
            const signer = crypto.createSign('RSA-SHA256');
            signer.update(unsigned);
            const signature = base64UrlEncode(signer.sign(sa.private_key));
            const jwt = `${unsigned}.${signature}`;

            const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                    assertion: jwt
                }).toString(),
                signal: AbortSignal.timeout(10000)
            });
            if (!res.ok) throw new Error(`Google OAuth JWT HTTP ${res.status}`);
            const data = await res.json();
            if (!data?.access_token) throw new Error('Access token Google tidak ditemukan.');
            return data.access_token;
        }

        if (this.clientId && this.clientSecret && this.refreshToken) {
            const res = await this.fetchImpl('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: this.clientId,
                    client_secret: this.clientSecret,
                    refresh_token: this.refreshToken,
                    grant_type: 'refresh_token'
                }).toString(),
                signal: AbortSignal.timeout(10000)
            });
            if (!res.ok) throw new Error(`Google OAuth refresh HTTP ${res.status}`);
            const data = await res.json();
            if (!data?.access_token) throw new Error('Access token Google tidak ditemukan.');
            return data.access_token;
        }

        throw new Error('Kredensial Google Calendar API belum dikonfigurasi.');
    }

    normalizeEvents({ tasks = [], reminders = [], customEvents = [] } = {}) {
        const events = [];

        for (const t of (tasks || [])) {
            if (!t.deadline_at || t.status === 'selesai') continue;
            const end = this.timeUtil.parseDateTimeWib(t.deadline_at);
            if (!end || Number.isNaN(end.getTime())) continue;
            const start = new Date(end.getTime() - 60 * 60 * 1000);
            events.push({
                uid: `niki-task-${t.id || crypto.randomBytes(4).toString('hex')}@niki-assistant`,
                title: `[Deadline] ${t.title}`,
                description: t.notes || 'Deadline tugas kuliah dari Niki Assistant',
                start,
                end
            });
        }

        for (const r of (reminders || [])) {
            const p = typeof r.payload === 'string' ? (() => { try { return JSON.parse(r.payload); } catch { return {}; } })() : (r.payload || {});
            if (r.type !== 'custom' && r.type !== 'personal') continue;
            const startRaw = p.event_at || r.remind_at;
            if (!startRaw) continue;
            const start = startRaw instanceof Date ? startRaw : this.timeUtil.parseDateTimeWib(startRaw);
            if (!start || Number.isNaN(start.getTime())) continue;
            const end = new Date(start.getTime() + 60 * 60 * 1000);
            events.push({
                uid: `niki-rem-${r.id || crypto.randomBytes(4).toString('hex')}@niki-assistant`,
                title: p.title || p.message_preview || 'Pengingat Niki',
                description: p.notes || 'Agenda pribadi dari Niki Assistant',
                start,
                end
            });
        }

        for (const c of (customEvents || [])) {
            if (!c?.title || !c?.start_at) continue;
            const start = this.timeUtil.parseDateTimeWib(c.start_at);
            if (!start || Number.isNaN(start.getTime())) continue;
            const end = c.end_at
                ? this.timeUtil.parseDateTimeWib(c.end_at)
                : new Date(start.getTime() + 60 * 60 * 1000);
            events.push({
                uid: `niki-evt-${crypto.randomBytes(4).toString('hex')}@niki-assistant`,
                title: c.title,
                description: c.description || 'Event dari Niki Assistant',
                start,
                end
            });
        }

        return events;
    }

    buildIcsCalendar(events = [], calendarName = 'Niki Assistant') {
        const dtstamp = formatIcsUtc(new Date());
        const lines = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'PRODID:-//Niki Assistant//WhatsApp Calendar Sync//ID',
            `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
            'CALSCALE:GREGORIAN',
            'METHOD:PUBLISH'
        ];

        for (const ev of events) {
            lines.push(
                'BEGIN:VEVENT',
                `UID:${ev.uid}`,
                `DTSTAMP:${dtstamp}`,
                `DTSTART:${formatIcsUtc(ev.start)}`,
                `DTEND:${formatIcsUtc(ev.end)}`,
                `SUMMARY:${escapeIcsText(ev.title)}`,
                `DESCRIPTION:${escapeIcsText(ev.description)}`,
                'END:VEVENT'
            );
        }

        lines.push('END:VCALENDAR');
        return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
    }

    async syncEvents(events = [], { forceIcs = false } = {}) {
        if (!Array.isArray(events) || events.length === 0) {
            return { ok: true, mode: 'empty', syncedCount: 0, message: 'Tidak ada tugas atau agenda aktif untuk disinkronkan.' };
        }

        if (!this.isApiConfigured()) {
            const icsBuffer = this.buildIcsCalendar(events);
            return {
                ok: true,
                mode: 'ics',
                syncedCount: events.length,
                icsBuffer,
                fileName: 'niki-schedule.ics',
                message: `Google Calendar API belum dikonfigurasi di .env, jadi aku buatkan file kalender (${events.length} event). Tinggal buka filenya di HP untuk langsung masuk ke Google Calendar.`
            };
        }

        const token = await this._getAccessToken();
        const synced = [];
        for (const ev of events) {
            const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events`;
            const res = await this.fetchImpl(url, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    summary: ev.title,
                    description: ev.description,
                    start: { dateTime: toIsoWibOffset(ev.start), timeZone: 'Asia/Jakarta' },
                    end: { dateTime: toIsoWibOffset(ev.end), timeZone: 'Asia/Jakarta' }
                }),
                signal: AbortSignal.timeout(10000)
            });
            if (!res.ok) {
                const errBody = await res.text().catch(() => '');
                throw new Error(`Google Calendar API HTTP ${res.status}: ${errBody.slice(0, 150)}`);
            }
            const created = await res.json();
            synced.push({ title: ev.title, id: created.id || null, htmlLink: created.htmlLink || null });
        }

        const out = {
            ok: true,
            mode: 'google_api',
            syncedCount: synced.length,
            events: synced
        };
        if (forceIcs) {
            out.icsBuffer = this.buildIcsCalendar(events);
            out.fileName = 'niki-schedule.ics';
        }
        return out;
    }
}

module.exports = GoogleCalendarService;
