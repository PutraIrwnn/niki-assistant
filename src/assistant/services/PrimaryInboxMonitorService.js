/**
 * PrimaryInboxMonitorService: Passive inbox capture, local keyword pre-filter,
 * Gemini task/reminder/note classification, pending confirmation gate, and owner notification.
 */

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const defaultTimeUtil = require('../utils/time');

const ACTIONABLE_SIGNAL_RE = /\b(tugas|deadline|dl|dikumpul|dikumpulkan|kumpul|kumpulkan|submit|pengumpulan|presentasi|makalah|laporan|praktikum|kuis|quiz|uts|uas|ujian|revisi|kelompok|rapat|meeting|zoom|gmeet|meet|jadwal|pindah\s+jam|libur|kosong|pengumuman|perhatian|info\s+penting|besok|lusa|minggu\s+depan|jam\s+\d{1,2}|pukul\s+\d{1,2}|tolong|minta\s+tolong|jangan\s+lupa|ingetin|ingat)\b/i;
const FINGERPRINT_TTL_MS = 5 * 60 * 1000;
const SAME_CHAT_DATE_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const RECENT_CAPTURE_WINDOW_MS = 12 * 60 * 60 * 1000;
const MAX_SEEN_MSG_IDS = 500;
const DAY_NAMES_ID = ['', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
const STOP_WORDS = new Set(['dan', 'di', 'ke', 'dari', 'yang', 'yg', 'untuk', 'buat', 'pada', 'dengan', 'atau', 'ini', 'itu', 'ya', 'yaa', 'aja', 'nya', 'rapat', 'kumpul', 'info', 'tugas', 'pengingat', 'agenda', 'catatan', 'mk']);

function normalizeTokens(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 2 && !STOP_WORDS.has(w));
}

function tokenOverlapRatio(a, b) {
    const tokensA = normalizeTokens(a);
    const tokensB = normalizeTokens(b);
    if (tokensA.length === 0 || tokensB.length === 0) return 0;
    const setB = new Set(tokensB);
    let hits = 0;
    for (const t of tokensA) {
        if (setB.has(t)) hits++;
    }
    return hits / Math.min(tokensA.length, tokensB.length);
}

function extractDatePart(dateTimeStr) {
    const m = String(dateTimeStr || '').match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
}

function stripCodeFences(raw) {
    return String(raw || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
}

function defaultConfig() {
    return {
        enabled: true,
        mode: 'all',
        watchedChats: [],
        ignoredChats: [],
        items: []
    };
}

class PrimaryInboxMonitorService {
    /**
     * @param {Object} [options]
     */
    constructor({
        filePath = path.resolve(process.cwd(), 'storage', 'primary_inbox.json'),
        geminiClient = null,
        pendingRepo = null,
        historyRepo = null,
        courseService = null,
        taskService = null,
        reminderService = null,
        noteService = null,
        ownerJid = null,
        timeUtil = defaultTimeUtil,
        maxStoredItems = 100
    } = {}) {
        this.filePath = path.resolve(filePath);
        this.geminiClient = geminiClient;
        this.pendingRepo = pendingRepo;
        this.historyRepo = historyRepo;
        this.courseService = courseService;
        this.taskService = taskService;
        this.reminderService = reminderService;
        this.noteService = noteService;
        this.ownerJid = ownerJid;
        this.timeUtil = timeUtil;
        this.maxStoredItems = maxStoredItems;

        this.config = defaultConfig();
        this.loaded = false;
        this.botSock = null;
        this.connectionState = 'disabled';
        this.seenMsgIds = new Set();
        this.recentTextFingerprints = new Map();
    }

    setBotSocket(sock) {
        this.botSock = sock || null;
    }

    setConnectionState(state) {
        this.connectionState = String(state || 'disabled');
    }

    async ensureLoaded() {
        if (this.loaded) return;
        try {
            const raw = await fs.readFile(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            this.config = {
                enabled: parsed?.enabled !== false,
                mode: parsed?.mode === 'whitelist' ? 'whitelist' : 'all',
                watchedChats: Array.isArray(parsed?.watchedChats) ? parsed.watchedChats : [],
                ignoredChats: Array.isArray(parsed?.ignoredChats) ? parsed.ignoredChats : [],
                items: Array.isArray(parsed?.items) ? parsed.items.slice(0, this.maxStoredItems) : []
            };
        } catch (err) {
            if (!err || err.code !== 'ENOENT') {
                this.config = defaultConfig();
            }
        }
        this.loaded = true;
    }

    async _persist() {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        await fs.writeFile(this.filePath, JSON.stringify(this.config, null, 2), 'utf8');
    }

    matchesLocalPreFilter(text) {
        const clean = String(text || '').trim();
        if (clean.length < 12) return false;
        return ACTIONABLE_SIGNAL_RE.test(clean);
    }

    _matchesChatFilter(list, { chatJid, chatName, senderName }) {
        const haystacks = [chatJid, chatName, senderName]
            .filter(Boolean)
            .map(s => String(s).trim().toLowerCase());
        if (haystacks.length === 0) return false;

        return list.some((term) => {
            const needle = String(term || '').trim().toLowerCase();
            if (!needle) return false;
            return haystacks.some(h => h.includes(needle) || h === needle);
        });
    }

    isChatAllowed({ chatJid = '', chatName = '', senderName = '' } = {}) {
        if (!this.config.enabled) return false;
        if (this._matchesChatFilter(this.config.ignoredChats, { chatJid, chatName, senderName })) {
            return false;
        }
        if (this.config.mode === 'whitelist') {
            return this._matchesChatFilter(this.config.watchedChats, { chatJid, chatName, senderName });
        }
        return true;
    }

    _recordAndCheckDuplicate({ waMessageId, chatJid, text }) {
        if (waMessageId) {
            if (this.seenMsgIds.has(waMessageId)) return true;
            this.seenMsgIds.add(waMessageId);
            if (this.seenMsgIds.size > MAX_SEEN_MSG_IDS) {
                const oldest = this.seenMsgIds.values().next().value;
                this.seenMsgIds.delete(oldest);
            }
        }

        const nowMs = Date.now();
        for (const [k, ts] of this.recentTextFingerprints.entries()) {
            if (nowMs - ts > FINGERPRINT_TTL_MS) {
                this.recentTextFingerprints.delete(k);
            }
        }

        const normText = String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
        const fpKey = `${chatJid || 'unknown'}:${normText}`;
        const prevTs = this.recentTextFingerprints.get(fpKey);
        if (prevTs && nowMs - prevTs <= FINGERPRINT_TTL_MS) {
            return true;
        }
        this.recentTextFingerprints.set(fpKey, nowMs);
        return false;
    }

    async _buildOwnerContext({ now = this.timeUtil.getNowWib(), chatJid = '' } = {}) {
        const todayStr = this.timeUtil.formatDateWib(now);
        const tomorrowDate = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const tomorrowStr = this.timeUtil.formatDateWib(tomorrowDate);

        const [rawCourses, todaySchedule, tomorrowSchedule, rawTasks, rawReminders] = await Promise.all([
            this.courseService?.courseRepo?.listCourses
                ? this.courseService.courseRepo.listCourses().catch(() => [])
                : Promise.resolve([]),
            this.courseService?.getEffectiveScheduleForDate
                ? this.courseService.getEffectiveScheduleForDate(todayStr).catch(() => [])
                : Promise.resolve([]),
            this.courseService?.getEffectiveScheduleForDate
                ? this.courseService.getEffectiveScheduleForDate(tomorrowStr).catch(() => [])
                : Promise.resolve([]),
            this.taskService?.getUpcomingTasks
                ? this.taskService.getUpcomingTasks(14).catch(() => [])
                : Promise.resolve([]),
            this.reminderService?.listUpcomingPending
                ? this.reminderService.listUpcomingPending(now, 20).catch(() => [])
                : Promise.resolve([])
        ]);

        const courses = (Array.isArray(rawCourses) ? rawCourses : []).map(c => ({
            name: c.name,
            alias: c.alias || null,
            lecturer: c.lecturer || null,
            slots: (c.schedules || []).map(s => `${DAY_NAMES_ID[s.day_of_week] || s.day_of_week} ${String(s.start_time || '').slice(0, 5)}-${String(s.end_time || '').slice(0, 5)}`)
        }));

        const compactSchedule = (list) => (Array.isArray(list) ? list : []).map(s => ({
            course: s.course_name || s.name,
            alias: s.course_alias || s.alias || null,
            time: `${s.start_time || ''}-${s.end_time || ''}`,
            lecturer: s.lecturer || null,
            override: s.is_override ? (s.override_type || 'override') : null
        }));

        const upcomingTasks = (Array.isArray(rawTasks) ? rawTasks : []).slice(0, 15).map(t => ({
            title: t.title,
            deadline_at: t.deadline_at || null
        }));

        const upcomingReminders = (Array.isArray(rawReminders) ? rawReminders : []).slice(0, 15).map(r => ({
            title: r.title,
            event_at: r.event_at || null,
            remind_at_wib: r.remind_at_wib || null
        }));

        const nowMs = Date.now();
        const recentChatCaptures = (this.config.items || [])
            .filter(i => {
                if (chatJid && i.chatJid !== chatJid) return false;
                const ts = Date.parse(i.createdAt || '');
                return Number.isFinite(ts) && (nowMs - ts) <= RECENT_CAPTURE_WINDOW_MS;
            })
            .slice(0, 5)
            .map(i => ({
                status: i.status,
                kind: i.kind,
                title: i.title,
                deadlineAt: i.deadlineAt || null,
                createdAt: i.createdAt
            }));

        return {
            courses,
            todaySchedule: compactSchedule(todaySchedule),
            tomorrowSchedule: compactSchedule(tomorrowSchedule),
            upcomingTasks,
            upcomingReminders,
            recentChatCaptures
        };
    }

    _findDuplicateCapture(analysis, { chatJid = '', ownerContext = null } = {}) {
        const targetDate = extractDatePart(analysis.deadline_at || analysis.remind_at);
        const nowMs = Date.now();

        for (const prev of (this.config.items || [])) {
            const prevTs = Date.parse(prev.createdAt || '');
            if (!Number.isFinite(prevTs) || nowMs - prevTs > RECENT_CAPTURE_WINDOW_MS) continue;

            const prevDate = extractDatePart(prev.deadlineAt || prev.remindAt);
            const sameChat = Boolean(chatJid && prev.chatJid === chatJid);
            const sameDate = Boolean(targetDate && prevDate && targetDate === prevDate);

            if (sameChat && sameDate && (nowMs - prevTs) <= SAME_CHAT_DATE_COOLDOWN_MS) {
                return { reason: 'duplicate_recent_capture', existing: prev };
            }
            if (tokenOverlapRatio(analysis.title, prev.title) >= 0.6 && (!targetDate || !prevDate || sameDate)) {
                return { reason: 'duplicate_recent_capture', existing: prev };
            }
        }

        const existingItems = [
            ...(ownerContext?.upcomingTasks || []).map(t => ({ title: t.title, date: extractDatePart(t.deadline_at) })),
            ...(ownerContext?.upcomingReminders || []).map(r => ({ title: r.title, date: extractDatePart(r.event_at || r.remind_at_wib) }))
        ];
        for (const ex of existingItems) {
            if (tokenOverlapRatio(analysis.title, ex.title) >= 0.6 && (!targetDate || !ex.date || targetDate === ex.date)) {
                return { reason: 'already_scheduled', existing: ex };
            }
        }

        return null;
    }

    async analyzeIncomingMessage({ text, senderName = '', chatName = '', isGroup = false, chatJid = '', now = this.timeUtil.getNowWib(), ownerContext = null } = {}) {
        if (!this.geminiClient || typeof this.geminiClient.generateTurn !== 'function') {
            return { is_actionable: false, kind: 'none' };
        }

        const ctx = ownerContext || await this._buildOwnerContext({ now, chatJid });
        const todayStr = this.timeUtil.formatDateWib(now);
        const timeStr = this.timeUtil.formatTimeWib(now);
        const weekCal = typeof this.timeUtil.buildWeekCalendarWib === 'function'
            ? this.timeUtil.buildWeekCalendarWib(now)
            : null;

        const systemInstruction = [
            'Kamu adalah filter klasifikasi pesan WhatsApp untuk asisten pribadi mahasiswa.',
            `Waktu sekarang (WIB): ${todayStr} pukul ${timeStr}.`,
            weekCal?.thisWeekLine ? `Kalender minggu ini: ${weekCal.thisWeekLine}` : '',
            weekCal?.nextWeekLine ? `Kalender minggu depan: ${weekCal.nextWeekLine}` : '',
            ctx.courses.length > 0 ? `Daftar matkul & jadwal reguler owner: ${JSON.stringify(ctx.courses)}` : '',
            ctx.todaySchedule.length > 0 ? `Jadwal efektif hari ini: ${JSON.stringify(ctx.todaySchedule)}` : '',
            ctx.tomorrowSchedule.length > 0 ? `Jadwal efektif besok: ${JSON.stringify(ctx.tomorrowSchedule)}` : '',
            ctx.upcomingTasks.length > 0 ? `Tugas aktif owner: ${JSON.stringify(ctx.upcomingTasks)}` : '',
            ctx.upcomingReminders.length > 0 ? `Agenda/pengingat aktif owner: ${JSON.stringify(ctx.upcomingReminders)}` : '',
            ctx.recentChatCaptures.length > 0 ? `Tangkapan 12 jam terakhir dari chat ini: ${JSON.stringify(ctx.recentChatCaptures)}` : '',
            'Aturan ketat:',
            '- Tentukan apakah pesan masuk ini berisi hal BARU yang PERLU DITINDAKLANJUTI owner: tugas kuliah, deadline, kuis/ujian, rapat/agenda, perubahan jadwal, atau permintaan tolong spesifik.',
            '- Obrolan santai, bercandaan, pertanyaan cek kesiapan/koordinasi live tanpa tugas baru ("ada yg udah siap presentasi blm", "udah join belum", "share linknya"), spam, atau promo wajib return is_actionable: false.',
            '- JIKA info/topik/acara tersebut sudah ada di tugas aktif, agenda aktif, jadwal reguler hari ini tanpa perubahan baru, atau sudah ada di tangkapan 12 jam terakhir dari chat ini -> wajib return is_actionable: false (jangan mengulang notifikasi).',
            '- JIKA pesan dari dosen/grup matkul menyebut jadwal/jam yang BENTROK atau TIDAK SESUAI dengan jadwal reguler matkul yang didaftarkan owner, tulis peringatan singkat di field `schedule_note` (contoh: "Di jadwalmu SPK terjadwal hari Kamis 08:00-10:30 WIB, bukan Selasa 19:00 WIB"). Jika sesuai atau tidak terkait matkul, isi `schedule_note`: null.',
            'Balas HANYA JSON valid tanpa markdown:',
            '{"is_actionable": boolean, "kind": "task"|"reminder"|"note"|"none", "title": string, "deadline_at": "YYYY-MM-DD HH:mm"|null, "remind_at": "YYYY-MM-DD HH:mm"|null, "summary": string, "schedule_note": string|null}'
        ].filter(Boolean).join('\n');

        const sourceDesc = isGroup
            ? `Grup "${chatName || 'Grup'}" oleh "${senderName || 'Seseorang'}"`
            : `Chat pribadi dari "${senderName || chatName || 'Seseorang'}"`;
        const prompt = `Sumber: ${sourceDesc}\nIsi pesan:\n${String(text || '').slice(0, 1200)}`;

        try {
            const turn = await this.geminiClient.generateTurn({
                systemInstruction,
                contents: [{ role: 'user', parts: [{ text: prompt }] }]
            });
            const rawJson = stripCodeFences(turn?.text);
            if (!rawJson) return { is_actionable: false, kind: 'none' };
            const parsed = JSON.parse(rawJson);
            const validKinds = new Set(['task', 'reminder', 'note']);
            if (!parsed || parsed.is_actionable !== true || !validKinds.has(parsed.kind)) {
                return { is_actionable: false, kind: 'none' };
            }
            return {
                is_actionable: true,
                kind: parsed.kind,
                title: String(parsed.title || 'Info dari WA Utama').trim().slice(0, 200),
                deadline_at: parsed.deadline_at ? String(parsed.deadline_at).trim() : null,
                remind_at: parsed.remind_at ? String(parsed.remind_at).trim() : null,
                summary: String(parsed.summary || text || '').trim().slice(0, 300),
                schedule_note: parsed.schedule_note ? String(parsed.schedule_note).trim().slice(0, 250) : null
            };
        } catch {
            return { is_actionable: false, kind: 'none' };
        }
    }

    _buildOwnerNotification(item, { hasOtherPending = false } = {}) {
        const who = item.isGroup
            ? `${item.senderName || 'Seseorang'} di grup ${item.chatName || 'Grup'}`
            : (item.senderName || item.chatName || 'Kontak WA utama');
        const kindLabel = item.kind === 'task'
            ? 'tugas'
            : (item.kind === 'reminder' ? 'pengingat/agenda' : 'catatan penting');
        const timeInfo = item.deadlineAt
            ? ` (waktu/deadline: ${item.deadlineAt} WIB)`
            : (item.remindAt ? ` (waktu: ${item.remindAt} WIB)` : '');

        const lines = [
            `Eh, barusan ada chat masuk di WA utamamu dari ${who} yang kayaknya penting nih:`,
            `"${item.rawSnippet}"`,
            `Terdeteksi sebagai ${kindLabel}: ${item.title}${timeInfo}.`
        ];
        if (item.scheduleNote) {
            lines.push(`Catatan jadwal: ${item.scheduleNote}`);
        }
        lines.push(
            hasOtherPending
                ? `Lagi ada konfirmasi sebelumnya yang masih nunggu nih, jadi kalau mau simpen yang ini bilang aja "simpen ${item.title}" ya.`
                : `Mau aku langsung simpen ke ${kindLabel} kamu sekarang? Balas "iya" aja kalau mau, atau bilang mau diubah ke mana ya.`
        );
        return lines.join('\n\n');
    }

    async handlePrimaryMessage(evt = {}) {
        await this.ensureLoaded();
        const {
            waMessageId = null,
            chatJid = '',
            chatName = '',
            senderName = '',
            senderPhone = '',
            isGroup = false,
            text = ''
        } = evt;

        if (!this.isChatAllowed({ chatJid, chatName, senderName })) {
            return { captured: false, reason: 'chat_filtered' };
        }
        if (!this.matchesLocalPreFilter(text)) {
            return { captured: false, reason: 'prefilter_skipped' };
        }
        if (this._recordAndCheckDuplicate({ waMessageId, chatJid, text })) {
            return { captured: false, reason: 'duplicate' };
        }

        const now = this.timeUtil.getNowWib();
        const ownerContext = await this._buildOwnerContext({ now, chatJid });
        const analysis = await this.analyzeIncomingMessage({
            text,
            senderName,
            chatName,
            isGroup,
            chatJid,
            now,
            ownerContext
        });

        if (!analysis.is_actionable || analysis.kind === 'none') {
            return { captured: false, reason: 'not_actionable' };
        }

        const dupCheck = this._findDuplicateCapture(analysis, { chatJid, ownerContext });
        if (dupCheck) {
            return { captured: false, reason: dupCheck.reason };
        }

        const item = {
            id: `inb_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            status: 'pending',
            kind: analysis.kind,
            title: analysis.title,
            summary: analysis.summary,
            scheduleNote: analysis.schedule_note || null,
            deadlineAt: analysis.deadline_at,
            remindAt: analysis.remind_at,
            rawSnippet: String(text || '').trim().slice(0, 500),
            chatJid,
            chatName: chatName || senderName || senderPhone || 'Unknown',
            senderName: senderName || senderPhone || 'Seseorang',
            senderPhone: senderPhone || null,
            isGroup: Boolean(isGroup),
            waMessageId,
            notifiedWaMsgId: null,
            createdAt: new Date().toISOString()
        };

        this.config.items.unshift(item);
        if (this.config.items.length > this.maxStoredItems) {
            this.config.items = this.config.items.slice(0, this.maxStoredItems);
        }
        await this._persist();

        let hasOtherPending = false;
        if (this.pendingRepo && this.ownerJid && typeof this.pendingRepo.create === 'function') {
            try {
                const existing = typeof this.pendingRepo.findActive === 'function'
                    ? await this.pendingRepo.findActive(this.ownerJid, now)
                    : null;
                if (!existing) {
                    const expiresAt = typeof this.timeUtil.addMinutes === 'function'
                        ? this.timeUtil.addMinutes(now, 30)
                        : new Date(now.getTime() + 30 * 60 * 1000);
                    await this.pendingRepo.create({
                        chat_jid: this.ownerJid,
                        action_type: 'save_inbox_item',
                        payload: { capture_id: item.id },
                        summary: `Simpan info WA utama (${item.title}) ke ${item.kind}`,
                        expires_at: expiresAt
                    });
                } else {
                    hasOtherPending = true;
                }
            } catch {
                // Keep capture even if pending_actions DB is temporarily unreachable
            }
        }

        const notifText = this._buildOwnerNotification(item, { hasOtherPending });

        let notified = false;
        if (this.botSock && typeof this.botSock.sendMessage === 'function' && this.ownerJid) {
            try {
                const sent = await this.botSock.sendMessage(this.ownerJid, { text: notifText });
                item.notifiedWaMsgId = sent?.key?.id || null;
                notified = true;
                await this._persist();
                if (this.historyRepo && typeof this.historyRepo.append === 'function') {
                    await this.historyRepo.append({
                        chat_jid: this.ownerJid,
                        role: 'model',
                        message: notifText,
                        wa_message_id: item.notifiedWaMsgId
                    }).catch(() => {});
                }
            } catch {
                notified = false;
            }
        }

        return { captured: true, item, notified };
    }

    async dismissCapturedItem(captureId = null) {
        await this.ensureLoaded();
        const item = captureId
            ? this.config.items.find(i => i.id === captureId) || null
            : this.config.items.find(i => i.status === 'pending') || null;
        if (!item) return { ok: false };
        if (item.status === 'pending') {
            item.status = 'dismissed';
            item.dismissedAt = new Date().toISOString();
            await this._persist();
        }
        return { ok: true, item };
    }

    _resolveDefaultDeadlineStr() {
        const now = this.timeUtil.getNowWib();
        const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const dateStr = this.timeUtil.formatDateWib(tomorrow);
        const timeStr = this.timeUtil.formatTimeWib(now);
        return `${dateStr} ${timeStr}`;
    }

    async saveCapturedItem({ captureId = null, saveAs = null, title = null, deadlineAt = null, remindAt = null } = {}) {
        await this.ensureLoaded();
        let item = null;
        if (captureId) {
            item = this.config.items.find(i => i.id === captureId) || null;
        } else {
            item = this.config.items.find(i => i.status === 'pending') || this.config.items[0] || null;
        }

        if (!item) {
            throw new Error('Item tangkapan WA utama tidak ditemukan.');
        }

        const kind = saveAs || item.kind || 'note';
        const finalTitle = String(title || item.title || 'Info dari WA Utama').trim();
        const sourceLabel = item.isGroup
            ? `${item.senderName} di ${item.chatName}`
            : item.senderName;
        const notesText = `Dari WA utama (${sourceLabel}): ${item.summary || item.rawSnippet}`;

        let record = null;
        if (kind === 'task') {
            if (!this.taskService?.createTask) {
                throw new Error('TaskService tidak tersedia.');
            }
            const finalDeadline = deadlineAt || item.deadlineAt || this._resolveDefaultDeadlineStr();
            record = await this.taskService.createTask({
                title: finalTitle,
                type: 'individu',
                deadline_at: finalDeadline,
                notes: notesText
            });
        } else if (kind === 'reminder') {
            if (!this.reminderService?.createPersonalReminder) {
                throw new Error('ReminderService tidak tersedia.');
            }
            const eventAt = deadlineAt || item.deadlineAt || null;
            const targetRemindAt = remindAt || item.remindAt || (!eventAt ? this._resolveDefaultDeadlineStr() : null);
            record = await this.reminderService.createPersonalReminder({
                title: finalTitle,
                eventAt,
                remindAt: targetRemindAt,
                notes: notesText
            });
        } else {
            if (!this.noteService?.addNote) {
                throw new Error('NoteService tidak tersedia.');
            }
            record = await this.noteService.addNote({
                content: `${finalTitle} — ${item.summary || item.rawSnippet} (dari ${sourceLabel})`,
                tags: 'wa-utama'
            });
        }

        item.status = 'saved';
        item.savedAs = kind;
        item.savedAt = new Date().toISOString();
        await this._persist();

        return { ok: true, savedAs: kind, item, record };
    }

    async listCaptures({ status = 'all', limit = 10 } = {}) {
        await this.ensureLoaded();
        const cap = Math.max(1, Math.min(Number(limit) || 10, 50));
        const filtered = status && status !== 'all'
            ? this.config.items.filter(i => i.status === status)
            : this.config.items;
        return filtered.slice(0, cap);
    }

    async configure({ action = 'status', chat_name = '' } = {}) {
        await this.ensureLoaded();
        const cleanChat = String(chat_name || '').trim();

        switch (action) {
            case 'pause':
                this.config.enabled = false;
                await this._persist();
                break;
            case 'resume':
                this.config.enabled = true;
                await this._persist();
                break;
            case 'ignore_chat':
                if (!cleanChat) throw new Error('Nama atau JID chat wajib diisi untuk ignore_chat.');
                if (!this.config.ignoredChats.some(c => c.toLowerCase() === cleanChat.toLowerCase())) {
                    this.config.ignoredChats.push(cleanChat);
                    await this._persist();
                }
                break;
            case 'unignore_chat':
                if (!cleanChat) throw new Error('Nama atau JID chat wajib diisi untuk unignore_chat.');
                this.config.ignoredChats = this.config.ignoredChats.filter(c => c.toLowerCase() !== cleanChat.toLowerCase());
                await this._persist();
                break;
            case 'watch_only_chat':
                if (!cleanChat) throw new Error('Nama atau JID chat wajib diisi untuk watch_only_chat.');
                this.config.mode = 'whitelist';
                if (!this.config.watchedChats.some(c => c.toLowerCase() === cleanChat.toLowerCase())) {
                    this.config.watchedChats.push(cleanChat);
                }
                await this._persist();
                break;
            case 'watch_all':
                this.config.mode = 'all';
                await this._persist();
                break;
            case 'status':
                break;
            default:
                throw new Error(`Action configure_primary_watcher tidak dikenal: "${action}".`);
        }

        return {
            ok: true,
            connectionState: this.connectionState,
            enabled: this.config.enabled,
            mode: this.config.mode,
            watchedChats: this.config.watchedChats,
            ignoredChats: this.config.ignoredChats,
            totalCaptured: this.config.items.length,
            pendingCount: this.config.items.filter(i => i.status === 'pending').length
        };
    }
}

module.exports = PrimaryInboxMonitorService;
