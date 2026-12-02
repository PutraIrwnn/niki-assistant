/**
 * NikiScheduler: Proactive reminder dispatcher, daily briefing, attendance alerts, and weekly recap
 */

const defaultTimeUtil = require('../utils/time');

const WEATHER_SLOTS = [
    { slot: 'pagi', type: 'weather_pagi', time: '07:00', expiresTime: '10:59' },
    { slot: 'siang', type: 'weather_siang', time: '12:00', expiresTime: '14:59' },
    { slot: 'sore', type: 'weather_sore', time: '16:00', expiresTime: '20:59' }
];

function safeParsePayload(raw) {
    if (!raw) return {};
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }
    return typeof raw === 'object' ? raw : {};
}

class NikiScheduler {
    /**
     * @param {Object} deps
     */
    constructor({
        ownerJid = process.env.ASSISTANT_OWNER_JID || null,
        reminderRepo,
        courseService = null,
        taskService = null,
        attendanceService = null,
        materialVaultService = null,
        weatherService = null,
        weeklyRecapService = null,
        timeUtil = defaultTimeUtil,
        intervalMs = 60 * 1000
    } = {}) {
        if (!reminderRepo) {
            throw new Error('reminderRepo is required for NikiScheduler');
        }
        this.ownerJid = ownerJid;
        this.reminderRepo = reminderRepo;
        this.courseService = courseService;
        this.taskService = taskService;
        this.attendanceService = attendanceService;
        this.materialVaultService = materialVaultService;
        this.weatherService = weatherService;
        this.weeklyRecapService = weeklyRecapService;
        this.timeUtil = timeUtil;
        this.intervalMs = intervalMs;

        this.sock = null;
        this.intervalId = null;
        this.isTickRunning = false;
    }

    /**
     * Updates active WhatsApp socket reference (safe across reconnects)
     * @param {Object|null} sock
     */
    setSocket(sock) {
        this.sock = sock;
    }

    /**
     * Starts polling interval if not already started
     */
    start() {
        if (this.intervalId) return;
        this.intervalId = setInterval(() => {
            this.runTick().catch(() => {});
        }, this.intervalMs);
    }

    /**
     * Stops polling interval
     */
    stop() {
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
        }
    }

    /**
     * Parses Date or naive WIB datetime string consistently into a Date
     * @param {Date|string|number|null|undefined} value
     * @returns {Date|null}
     */
    _toDate(value) {
        if (value === null || value === undefined) return null;
        if (value instanceof Date) return value;
        if (typeof this.timeUtil?.parseDateTimeWib === 'function') {
            return this.timeUtil.parseDateTimeWib(value);
        }
        return new Date(value);
    }

    /**
     * Runs a single scheduler tick: seed daily markers, expire stale reminders, and dispatch due reminders
     * @param {Date|string} [now]
     */
    async runTick(now = this.timeUtil.getNowWib()) {
        if (this.isTickRunning) return;
        this.isTickRunning = true;

        try {
            const nowDate = this._toDate(now) || new Date();
            await this._seedDailyMarkers(nowDate);

            const dueReminders = await this.reminderRepo.findDuePending(nowDate);
            for (const reminder of (dueReminders || [])) {
                const expiresAtDate = this._toDate(reminder.expires_at);
                if (expiresAtDate && expiresAtDate < nowDate) {
                    if (typeof this.reminderRepo.markExpired === 'function') {
                        await this.reminderRepo.markExpired(reminder.id);
                    }
                    continue;
                }

                if (!this.sock || typeof this.sock.sendMessage !== 'function' || !this.ownerJid) {
                    continue;
                }

                const payload = safeParsePayload(reminder.payload);
                const text = await this._formatReminderMessage(reminder, payload, nowDate);
                if (!text) continue;

                try {
                    let res = null;
                    if (reminder.type === 'weekly_recap' && typeof this.weeklyRecapService?.generateRecapImage === 'function') {
                        try {
                            const { pngBuffer } = await this.weeklyRecapService.generateRecapImage(nowDate);
                            if (Buffer.isBuffer(pngBuffer)) {
                                res = await this.sock.sendMessage(this.ownerJid, { image: pngBuffer, caption: text });
                            }
                        } catch {
                            res = null;
                        }
                    }
                    if (!res) {
                        res = await this.sock.sendMessage(this.ownerJid, { text });
                    }
                    const waMessageId = res?.key?.id || null;
                    if (typeof this.reminderRepo.markSent === 'function') {
                        await this.reminderRepo.markSent(reminder.id, waMessageId);
                    }
                } catch {
                    // Keep reminder pending so next tick can retry once WA connection stabilizes
                }
            }
        } finally {
            this.isTickRunning = false;
        }
    }

    async _hasMarker(type, dateStr, markerKey) {
        if (typeof this.reminderRepo.existsDailyMarker !== 'function') {
            return false;
        }
        return await this.reminderRepo.existsDailyMarker(type, dateStr, markerKey);
    }

    async _seedDailyMarkers(nowDate) {
        if (typeof this.reminderRepo.createBulk !== 'function') {
            return;
        }

        const dateStr = this.timeUtil.formatDateWib(nowDate);
        const dayOfWeek = this.timeUtil.getDayOfWeekWib(nowDate);
        const toInsert = [];

        // 1. Daily briefing at 06:30 WIB
        const briefingKey = `daily_briefing:${dateStr}`.slice(0, 64);
        if (!(await this._hasMarker('daily_briefing', dateStr, briefingKey))) {
            toInsert.push({
                task_id: null,
                type: 'daily_briefing',
                remind_at: this.timeUtil.parseDateTimeWib(`${dateStr} 06:30`),
                expires_at: this.timeUtil.parseDateTimeWib(`${dateStr} 23:59`),
                status: 'pending',
                payload: { date: dateStr },
                marker_key: briefingKey
            });
        }

        // 2. Class attendance reminders from today's effective schedule
        if (typeof this.courseService?.getEffectiveScheduleForDate === 'function') {
            const slots = await this.courseService.getEffectiveScheduleForDate(dateStr).catch(() => []);
            for (const slot of (slots || [])) {
                const startTime = slot.start_time || slot.startTime;
                const endTime = slot.end_time || slot.endTime;
                if (!startTime) continue;

                const courseId = slot.course_id ?? slot.courseId ?? slot.id ?? 'x';
                const attKey = `attendance:${dateStr}:${courseId}:${startTime}`.slice(0, 64);
                if (await this._hasMarker('attendance', dateStr, attKey)) {
                    continue;
                }

                const remindAt = this.timeUtil.parseDateTimeWib(`${dateStr} ${startTime}`);
                const expiresAt = endTime
                    ? this.timeUtil.parseDateTimeWib(`${dateStr} ${endTime}`)
                    : this.timeUtil.addMinutes(remindAt, 120);

                toInsert.push({
                    task_id: null,
                    type: 'attendance',
                    remind_at: remindAt,
                    expires_at: expiresAt,
                    status: 'pending',
                    payload: {
                        courseId: slot.course_id ?? slot.courseId ?? null,
                        courseName: slot.course_name || slot.name || 'Mata Kuliah',
                        startTime,
                        endTime: endTime || null,
                        room: slot.room || null,
                        date: dateStr
                    },
                    marker_key: attKey
                });
            }
        }

        // 3. Weather updates (pagi 07:00, siang 12:00, sore 16:00 WIB) when weatherService is enabled
        if (this.weatherService && typeof this.weatherService.formatWeatherReminder === 'function') {
            for (const cfg of WEATHER_SLOTS) {
                const weatherKey = `${cfg.type}:${dateStr}`.slice(0, 64);
                if (!(await this._hasMarker(cfg.type, dateStr, weatherKey))) {
                    toInsert.push({
                        task_id: null,
                        type: cfg.type,
                        remind_at: this.timeUtil.parseDateTimeWib(`${dateStr} ${cfg.time}`),
                        expires_at: this.timeUtil.parseDateTimeWib(`${dateStr} ${cfg.expiresTime}`),
                        status: 'pending',
                        payload: { date: dateStr, slot: cfg.slot },
                        marker_key: weatherKey
                    });
                }
            }
        }

        // 4. Sunday weekly recap at 19:30 WIB (ISO weekday 7 = Minggu)
        if (dayOfWeek === 7) {
            const recapKey = `weekly_recap:${dateStr}`.slice(0, 64);
            if (!(await this._hasMarker('weekly_recap', dateStr, recapKey))) {
                toInsert.push({
                    task_id: null,
                    type: 'weekly_recap',
                    remind_at: this.timeUtil.parseDateTimeWib(`${dateStr} 19:30`),
                    expires_at: this.timeUtil.parseDateTimeWib(`${dateStr} 23:59`),
                    status: 'pending',
                    payload: { date: dateStr },
                    marker_key: recapKey
                });
            }
        }

        if (toInsert.length > 0) {
            await this.reminderRepo.createBulk(toInsert);
        }
    }

    async _formatReminderMessage(reminder, payload, nowDate) {
        const dateStr = payload.date || this.timeUtil.formatDateWib(nowDate);

        switch (reminder.type) {
            case 'attendance': {
                const courseName = payload.courseName || payload.course_name || 'Mata Kuliah';
                const startTime = payload.startTime || payload.start_time || '-';
                const room = payload.room || '-';
                if (typeof this.attendanceService?.formatAttendanceReminderText === 'function') {
                    return this.attendanceService.formatAttendanceReminderText(courseName, startTime, room);
                }
                return `⏰ *Presensi Kuliah: ${courseName}*\n🕒 ${startTime} | Ruang: ${room}`;
            }

            case 'daily_briefing': {
                const [schedule, upcoming] = await Promise.all([
                    typeof this.courseService?.getEffectiveScheduleForDate === 'function'
                        ? this.courseService.getEffectiveScheduleForDate(dateStr).catch(() => [])
                        : Promise.resolve([]),
                    typeof this.taskService?.getUpcomingTasks === 'function'
                        ? this.taskService.getUpcomingTasks(7).catch(() => [])
                        : Promise.resolve([])
                ]);

                const lines = [`Pagi! Ini jadwal kamu hari ini (${dateStr}):`, ''];
                if (schedule && schedule.length > 0) {
                    for (const s of schedule) {
                        const name = s.course_name || s.name || 'Matkul';
                        const start = s.start_time || s.startTime || '-';
                        const end = s.end_time || s.endTime || '-';
                        const room = s.room ? ` (${s.room})` : '';
                        lines.push(`- ${start}-${end}: ${name}${room}`);
                    }
                } else {
                    lines.push('Hari ini kosong, gak ada jadwal kuliah kok.');
                }

                lines.push('', 'Tugas yang deket dalam 7 hari ke depan:');
                if (upcoming && upcoming.length > 0) {
                    for (const t of upcoming.slice(0, 5)) {
                        const dlObj = this._toDate(t.deadline_at);
                        const dlDate = dlObj ? this.timeUtil.formatDateWib(dlObj) : '-';
                        const dlTime = dlObj ? this.timeUtil.formatTimeWib(dlObj) : '';
                        lines.push(`- ${t.title}, deadline ${dlDate} ${dlTime} (progress ${t.progress_pct ?? 0}%)`);
                    }
                } else {
                    lines.push('Belum ada deadline mendesak minggu ini, aman ya.');
                }

                return lines.join('\n');
            }

            case 'weekly_recap': {
                const [upcoming, staleMaterials] = await Promise.all([
                    typeof this.taskService?.getUpcomingTasks === 'function'
                        ? this.taskService.getUpcomingTasks(7).catch(() => [])
                        : Promise.resolve([]),
                    typeof this.materialVaultService?.listStaleMaterials === 'function'
                        ? this.materialVaultService.listStaleMaterials(60).catch(() => [])
                        : Promise.resolve([])
                ]);

                const lines = [`Malam minggu! Aku rekapin tugas buat minggu depan ya (${dateStr}):`, ''];
                if (upcoming && upcoming.length > 0) {
                    for (const t of upcoming.slice(0, 7)) {
                        const dlObj = this._toDate(t.deadline_at);
                        const dlDate = dlObj ? this.timeUtil.formatDateWib(dlObj) : '-';
                        lines.push(`- ${t.title}, deadline ${dlDate} (progress ${t.progress_pct ?? 0}%)`);
                    }
                } else {
                    lines.push('Minggu depan aman kok, belum ada deadline tugas aktif.');
                }

                if (staleMaterials && staleMaterials.length > 0) {
                    lines.push('', 'Btw ada beberapa file materi yang udah >60 hari gak dibuka:');
                    for (const m of staleMaterials.slice(0, 5)) {
                        lines.push(`- ${m.title || m.original_filename}`);
                    }
                    lines.push('Kalau udah gak kepake, bales aja ya nanti aku bantu bersihin.');
                }

                return lines.join('\n');
            }

            case 'snooze': {
                const title = payload.title || payload.message_preview || 'Pengingat';
                return `Ngingetin lagi ya soal ${title}. Bales pesan ini aja kalau udah beres atau mau ditunda lagi.`;
            }

            case 'weather_pagi':
            case 'weather_siang':
            case 'weather_sore': {
                const slot = payload.slot || reminder.type.replace('weather_', '');
                if (typeof this.weatherService?.formatWeatherReminder === 'function') {
                    return await this.weatherService.formatWeatherReminder(slot, nowDate);
                }
                return null;
            }

            case 'custom':
            case 'personal': {
                const title = payload.title || payload.message_preview || 'Agenda kamu';
                const eventText = payload.event_at ? ` (jadwal jam ${payload.event_at})` : '';
                const notesText = payload.notes ? `\nCatatan: ${payload.notes}` : '';
                return `Haloo, aku ngingetin yaa soal ${title}${eventText}. Pelan-pelan siap-siap ya, bales pesan ini aja kalau udah beres atau mau ditunda bentar.${notesText}`;
            }

            case 'task_deadline':
            default: {
                const title = payload.title || payload.message_preview || 'Tugas';
                const dlObj = this._toDate(payload.deadline_at);
                const dlText = dlObj
                    ? ` (deadline ${this.timeUtil.formatDateWib(dlObj)} ${this.timeUtil.formatTimeWib(dlObj)} WIB)`
                    : '';
                return `Haloo, jangan lupa ada ${title}${dlText} ya. Kabari aja dengan reply pesan ini kalau udah beres atau mau di-snooze dulu.`;
            }
        }
    }
}

module.exports = NikiScheduler;
