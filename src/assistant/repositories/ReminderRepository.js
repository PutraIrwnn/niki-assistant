/**
 * ReminderRepository: MySQL persistence for Niki Assistant reminders
 */

const { parseDateTimeWib } = require('../utils/time');

function parsePayload(raw) {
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

function serializePayload(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') return raw;
    return JSON.stringify(raw);
}

function hydrateRow(row) {
    if (!row) return null;
    return {
        ...row,
        payload: parsePayload(row.payload)
    };
}

class ReminderRepository {
    /**
     * @param {import('mysql2/promise').Pool} [dbPool]
     */
    constructor(dbPool = null) {
        this.db = dbPool;
    }

    getDb() {
        if (!this.db) {
            this.db = require('../../config/db');
        }
        return this.db;
    }

    /**
     * Bulk inserts reminders using INSERT IGNORE so unique marker_key collisions are skipped idempotently
     * @param {Array<Object>} rows
     * @returns {Promise<Array<Object>>}
     */
    async createBulk(rows = []) {
        if (!Array.isArray(rows) || rows.length === 0) {
            return [];
        }

        const db = this.getDb();
        const normalized = rows.map(r => {
            const rawMarker = r.marker_key !== undefined ? r.marker_key : (r.markerKey !== undefined ? r.markerKey : null);
            return {
                task_id: r.task_id !== undefined ? r.task_id : (r.taskId !== undefined ? r.taskId : null),
                type: r.type,
                remind_at: r.remind_at || r.remindAt,
                expires_at: r.expires_at !== undefined ? r.expires_at : (r.expiresAt !== undefined ? r.expiresAt : null),
                status: r.status || 'pending',
                payload: r.payload !== undefined ? r.payload : null,
                marker_key: rawMarker ? String(rawMarker).slice(0, 64) : null
            };
        });

        const placeholders = normalized.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
        const params = [];
        for (const r of normalized) {
            params.push(
                r.task_id,
                r.type,
                r.remind_at,
                r.expires_at,
                r.status,
                serializePayload(r.payload),
                r.marker_key
            );
        }

        const [result] = await db.execute(
            `INSERT IGNORE INTO reminders (task_id, type, remind_at, expires_at, status, payload, marker_key)
             VALUES ${placeholders}`,
            params
        );

        const baseId = result && result.insertId ? Number(result.insertId) : null;
        return normalized.map((r, idx) => ({
            ...(baseId && result.affectedRows === normalized.length ? { id: baseId + idx } : {}),
            ...r,
            payload: parsePayload(r.payload)
        }));
    }

    /**
     * Cancels all pending reminders associated with a task
     * @param {number} taskId
     * @returns {Promise<number>}
     */
    async cancelByTaskId(taskId) {
        const db = this.getDb();
        const [result] = await db.execute(
            `UPDATE reminders SET status = 'cancelled' WHERE task_id = ? AND status = 'pending'`,
            [taskId]
        );
        return result.affectedRows || 0;
    }

    /**
     * Cancels a specific pending reminder by ID
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async cancelById(id) {
        if (!id) return false;
        const db = this.getDb();
        const [result] = await db.execute(
            `UPDATE reminders SET status = 'cancelled' WHERE id = ? AND status = 'pending'`,
            [id]
        );
        return (result.affectedRows || 0) > 0;
    }

    /**
     * Lists upcoming active pending reminders not yet expired.
     * Inlines positive integer LIMIT to avoid MySQL error 1210.
     * @param {Date|string} [now=new Date()]
     * @param {number} [limit=20]
     * @returns {Promise<Array<Object>>}
     */
    async listUpcomingPending(now = new Date(), limit = 20) {
        const db = this.getDb();
        const nowDate = now instanceof Date ? now : parseDateTimeWib(now);
        const raw = parseInt(limit, 10);
        const safeLimit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 100) : 20;
        const [rows] = await db.execute(
            `SELECT * FROM reminders
             WHERE status = 'pending'
               AND (expires_at IS NULL OR expires_at >= ?)
             ORDER BY remind_at ASC, id ASC
             LIMIT ${safeLimit}`,
            [nowDate]
        );
        return (rows || []).map(hydrateRow);
    }

    /**
     * Finds all pending reminders due at or before `now`
     * @param {Date|string} [now=new Date()]
     * @returns {Promise<Array<Object>>}
     */
    async findDuePending(now = new Date()) {
        const db = this.getDb();
        const nowDate = now instanceof Date ? now : parseDateTimeWib(now);
        const [rows] = await db.execute(
            `SELECT * FROM reminders WHERE status = 'pending' AND remind_at <= ? ORDER BY remind_at ASC, id ASC`,
            [nowDate]
        );
        return (rows || []).map(hydrateRow);
    }

    /**
     * Finds a reminder by its sent WhatsApp message ID
     * @param {string} waMessageId
     * @returns {Promise<Object|null>}
     */
    async findByWaMessageId(waMessageId) {
        if (!waMessageId) return null;
        const db = this.getDb();
        const [rows] = await db.execute(
            `SELECT * FROM reminders WHERE wa_message_id = ? ORDER BY id DESC LIMIT 1`,
            [waMessageId]
        );
        return rows && rows.length > 0 ? hydrateRow(rows[0]) : null;
    }

    /**
     * Finds a reminder by ID
     * @param {number} id
     * @returns {Promise<Object|null>}
     */
    async findById(id) {
        if (!id) return null;
        const db = this.getDb();
        const [rows] = await db.execute('SELECT * FROM reminders WHERE id = ?', [id]);
        return rows && rows.length > 0 ? hydrateRow(rows[0]) : null;
    }

    /**
     * Marks a reminder as sent and records its WhatsApp message ID
     * @param {number} id
     * @param {string|null} [waMessageId=null]
     * @returns {Promise<boolean>}
     */
    async markSent(id, waMessageId = null) {
        const db = this.getDb();
        const [result] = await db.execute(
            `UPDATE reminders SET status = 'sent', wa_message_id = ?, sent_at = ? WHERE id = ?`,
            [waMessageId, new Date(), id]
        );
        return (result.affectedRows || 0) > 0;
    }

    /**
     * Marks a reminder as expired
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async markExpired(id) {
        const db = this.getDb();
        const [result] = await db.execute(
            `UPDATE reminders SET status = 'expired' WHERE id = ?`,
            [id]
        );
        return (result.affectedRows || 0) > 0;
    }

    /**
     * Marks a reminder as done
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async markDone(id) {
        const db = this.getDb();
        const [result] = await db.execute(
            `UPDATE reminders SET status = 'done' WHERE id = ?`,
            [id]
        );
        return (result.affectedRows || 0) > 0;
    }

    /**
     * Inserts a snooze reminder
     * @param {Object} input
     * @returns {Promise<Object>}
     */
    async createSnooze(input = {}) {
        const db = this.getDb();
        const taskId = input.task_id !== undefined ? input.task_id : (input.taskId !== undefined ? input.taskId : null);
        const remindAt = input.remind_at || input.remindAt || input.scheduled_at || input.scheduledAt;
        const expiresAt = input.expires_at !== undefined ? input.expires_at : (input.expiresAt !== undefined ? input.expiresAt : null);
        const rawPayload = input.payload !== undefined
            ? input.payload
            : (input.messagePreview || input.message_preview ? { message_preview: input.messagePreview || input.message_preview } : null);

        const [result] = await db.execute(
            `INSERT INTO reminders (task_id, type, remind_at, expires_at, status, payload)
             VALUES (?, 'snooze', ?, ?, 'pending', ?)`,
            [taskId, remindAt, expiresAt, serializePayload(rawPayload)]
        );

        return {
            id: result.insertId,
            task_id: taskId,
            type: 'snooze',
            remind_at: remindAt,
            expires_at: expiresAt,
            status: 'pending',
            payload: parsePayload(rawPayload)
        };
    }

    /**
     * Checks whether a daily/periodic marker already exists
     * @param {string} type
     * @param {string} dateStr
     * @param {string|null} [markerKey=null]
     * @returns {Promise<boolean>}
     */
    async existsDailyMarker(type, dateStr, markerKey = null) {
        const db = this.getDb();
        const key = String(markerKey || `${type}:${dateStr}`).slice(0, 64);
        const [rows] = await db.execute(
            `SELECT id FROM reminders WHERE marker_key = ? LIMIT 1`,
            [key]
        );
        return Boolean(rows && rows.length > 0);
    }
}

module.exports = ReminderRepository;
