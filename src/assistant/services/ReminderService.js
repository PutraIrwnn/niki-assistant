/**
 * ReminderService: Business logic for WA reply lookup, reminder completion, and snoozing
 */

const defaultTimeUtil = require('../utils/time');

function parsePayloadSafe(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
        try {
            return JSON.parse(raw);
        } catch {
            return raw;
        }
    }
    return raw;
}

class ReminderService {
    /**
     * @param {Object} reminderRepo
     * @param {Object} [timeUtil]
     */
    constructor(reminderRepo, timeUtil = defaultTimeUtil) {
        if (!reminderRepo) {
            throw new Error('reminderRepo is required for ReminderService');
        }
        this.reminderRepo = reminderRepo;
        this.timeUtil = timeUtil;
    }

    /**
     * Finds a reminder by WA stanza/message ID and ensures payload JSON is parsed
     * @param {string} waMessageId
     * @returns {Promise<Object|null>}
     */
    async findByWaMessageId(waMessageId) {
        if (!waMessageId) return null;
        const row = await this.reminderRepo.findByWaMessageId(waMessageId);
        if (!row) return null;
        return {
            ...row,
            payload: parsePayloadSafe(row.payload)
        };
    }

    /**
     * Marks a reminder as done
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async markReminderDone(id) {
        if (!id) return false;
        return await this.reminderRepo.markDone(id);
    }

    /**
     * Creates a snooze reminder, supporting both `remindAt` and `scheduledAt`
     * @param {Object} input
     * @returns {Promise<Object>}
     */
    async createSnooze(input = {}) {
        const reminderId = input.reminderId !== undefined ? input.reminderId : (input.reminder_id ?? null);
        let taskId = input.taskId !== undefined ? input.taskId : (input.task_id ?? null);
        let messagePreview = input.messagePreview !== undefined ? input.messagePreview : (input.message_preview ?? null);

        const rawTime = input.remindAt ?? input.remind_at ?? input.scheduledAt ?? input.scheduled_at ?? null;
        const remindAt = rawTime
            ? this.timeUtil.parseDateTimeWib(rawTime)
            : this.timeUtil.addMinutes(this.timeUtil.getNowWib(), 30);

        const rawExpires = input.expiresAt ?? input.expires_at ?? null;
        const expiresAt = rawExpires ? this.timeUtil.parseDateTimeWib(rawExpires) : null;

        let parentTitle = null;
        if (reminderId && (taskId === null || !messagePreview) && typeof this.reminderRepo.findById === 'function') {
            const parent = await this.reminderRepo.findById(reminderId);
            if (parent) {
                if (taskId === null && parent.task_id !== undefined && parent.task_id !== null) {
                    taskId = parent.task_id;
                }
                const parentPayload = parsePayloadSafe(parent.payload);
                if (parentPayload && typeof parentPayload === 'object') {
                    parentTitle = parentPayload.title || parentPayload.courseName || parentPayload.message_preview || null;
                }
            }
        }

        const payload = {
            ...(input.payload && typeof input.payload === 'object' ? input.payload : {}),
            reminder_id: reminderId,
            task_id: taskId,
            title: (input.payload && input.payload.title) || parentTitle || messagePreview || null,
            message_preview: messagePreview || parentTitle || null
        };

        if (typeof this.reminderRepo.createSnooze === 'function') {
            return await this.reminderRepo.createSnooze({
                taskId,
                remindAt,
                expiresAt,
                payload
            });
        }

        const created = await this.reminderRepo.createBulk([{
            task_id: taskId,
            type: 'snooze',
            remind_at: remindAt,
            expires_at: expiresAt,
            status: 'pending',
            payload
        }]);
        return created[0] || null;
    }

    /**
     * Creates a personal agenda/event reminder. Defaults to reminding 60 minutes before event_at.
     * @param {Object} input
     * @returns {Promise<Object>}
     */
    async createPersonalReminder(input = {}) {
        const title = String(input.title || input.message || '').trim();
        if (!title) {
            throw new Error('Judul pengingat wajib diisi.');
        }

        const now = this.timeUtil.getNowWib();
        const rawEvent = input.eventAt ?? input.event_at ?? null;
        const rawRemind = input.remindAt ?? input.remind_at ?? null;
        const rawLead = input.leadMinutes ?? input.lead_minutes;
        const leadMinutes = (rawLead !== undefined && rawLead !== null && Number.isFinite(Number(rawLead)))
            ? Math.max(0, Number(rawLead))
            : 60;

        const eventAt = rawEvent ? this.timeUtil.parseDateTimeWib(rawEvent) : null;
        if (eventAt && Number.isNaN(eventAt.getTime())) {
            throw new Error('Format waktu acara (event_at) tidak valid. Gunakan YYYY-MM-DD HH:mm WIB.');
        }

        let remindAt = rawRemind ? this.timeUtil.parseDateTimeWib(rawRemind) : null;
        if (remindAt && Number.isNaN(remindAt.getTime())) {
            throw new Error('Format waktu pengingat (remind_at) tidak valid. Gunakan YYYY-MM-DD HH:mm WIB.');
        }

        if (!eventAt && !remindAt) {
            throw new Error('Isi minimal event_at atau remind_at dengan format YYYY-MM-DD HH:mm WIB.');
        }

        let adjusted = false;
        if (!remindAt && eventAt) {
            remindAt = this.timeUtil.addMinutes(eventAt, -leadMinutes);
            if (remindAt <= now && eventAt > now) {
                const fifteenMinBefore = this.timeUtil.addMinutes(eventAt, -15);
                remindAt = fifteenMinBefore > now ? fifteenMinBefore : this.timeUtil.addMinutes(now, 1);
                adjusted = true;
            }
        }

        if (remindAt <= now && (!eventAt || eventAt <= now)) {
            throw new Error('Waktu acara/pengingat sudah lewat dari waktu sekarang.');
        }

        const expiresAt = eventAt
            ? this.timeUtil.addMinutes(eventAt, 120)
            : this.timeUtil.addMinutes(remindAt, 180);

        const formatWib = (d) => `${this.timeUtil.formatDateWib(d)} ${this.timeUtil.formatTimeWib(d)} WIB`;
        const eventAtWib = eventAt ? formatWib(eventAt) : null;
        const remindAtWib = formatWib(remindAt);

        const payload = {
            title,
            event_at: eventAtWib,
            notes: input.notes ? String(input.notes).trim() : null,
            message_preview: title
        };

        const created = await this.reminderRepo.createBulk([{
            task_id: null,
            type: 'custom',
            remind_at: remindAt,
            expires_at: expiresAt,
            status: 'pending',
            payload
        }]);

        return {
            ...(created[0] || { type: 'custom', remind_at: remindAt, expires_at: expiresAt, status: 'pending', payload }),
            title,
            event_at_wib: eventAtWib,
            remind_at_wib: remindAtWib,
            adjusted
        };
    }

    /**
     * Lists upcoming active pending reminders formatted with WIB timestamps
     * @param {Date|string} [now]
     * @param {number} [limit=20]
     * @returns {Promise<Array<Object>>}
     */
    async listUpcomingPending(now = this.timeUtil.getNowWib(), limit = 20) {
        if (typeof this.reminderRepo.listUpcomingPending !== 'function') {
            return [];
        }
        const rows = await this.reminderRepo.listUpcomingPending(now, limit);
        return (rows || []).map(row => {
            const payload = parsePayloadSafe(row.payload) || {};
            const remindDate = row.remind_at instanceof Date ? row.remind_at : this.timeUtil.parseDateTimeWib(row.remind_at);
            const remindAtWib = remindDate && !Number.isNaN(remindDate.getTime())
                ? `${this.timeUtil.formatDateWib(remindDate)} ${this.timeUtil.formatTimeWib(remindDate)} WIB`
                : null;
            return {
                id: row.id,
                type: row.type,
                task_id: row.task_id ?? null,
                title: payload.title || payload.courseName || payload.message_preview || row.type,
                event_at: payload.event_at || null,
                remind_at_wib: remindAtWib,
                notes: payload.notes || null
            };
        });
    }

    /**
     * Cancels a pending reminder by ID
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async cancelReminder(id) {
        if (!id || typeof this.reminderRepo.cancelById !== 'function') return false;
        return await this.reminderRepo.cancelById(id);
    }
}

module.exports = ReminderService;
