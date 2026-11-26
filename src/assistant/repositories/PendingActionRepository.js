/**
 * PendingActionRepository: MySQL persistence for 2-phase confirmation actions
 */

const VALID_STATUSES = ['pending', 'confirmed', 'cancelled', 'expired'];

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

class PendingActionRepository {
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
     * Creates a new pending confirmation action
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async create(data = {}) {
        const db = this.getDb();
        const chatJid = data.chat_jid || data.chatJid;
        const actionType = data.action_type || data.actionType;
        const rawPayload = data.payload !== undefined ? data.payload : null;
        const serializedPayload = rawPayload !== null
            ? (typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload))
            : null;
        const summary = data.summary || null;
        const expiresAt = data.expires_at || data.expiresAt || new Date(Date.now() + 5 * 60 * 1000);

        await db.execute(
            `UPDATE pending_actions SET status = 'cancelled'
             WHERE chat_jid = ? AND status = 'pending'`,
            [chatJid]
        );

        const [result] = await db.execute(
            `INSERT INTO pending_actions (chat_jid, action_type, payload, summary, status, expires_at)
             VALUES (?, ?, ?, ?, 'pending', ?)`,
            [chatJid, actionType, serializedPayload, summary, expiresAt]
        );

        return {
            id: result.insertId,
            chat_jid: chatJid,
            action_type: actionType,
            payload: parsePayload(rawPayload),
            summary,
            status: 'pending',
            expires_at: expiresAt
        };
    }

    /**
     * Expires stale pending actions and returns the latest active pending action for chatJid
     * @param {string} chatJid
     * @param {Date} [now=new Date()]
     * @returns {Promise<Object|null>}
     */
    async findActive(chatJid, now = new Date()) {
        const db = this.getDb();
        const nowDate = now instanceof Date ? now : new Date(now);

        await db.execute(
            `UPDATE pending_actions SET status = 'expired'
             WHERE chat_jid = ? AND status = 'pending' AND expires_at <= ?`,
            [chatJid, nowDate]
        );

        const [rows] = await db.execute(
            `SELECT * FROM pending_actions
             WHERE chat_jid = ? AND status = 'pending' AND expires_at > ?
             ORDER BY id DESC LIMIT 1`,
            [chatJid, nowDate]
        );

        if (!rows || rows.length === 0) {
            return null;
        }

        const row = rows[0];
        return {
            ...row,
            payload: parsePayload(row.payload)
        };
    }

    /**
     * Resolves a pending action status ('confirmed' | 'cancelled' | 'expired')
     * @param {number} id
     * @param {string} status
     * @returns {Promise<Object>}
     */
    async resolve(id, status) {
        if (!VALID_STATUSES.includes(status)) {
            throw new Error(`Invalid pending action status: ${status}`);
        }
        const db = this.getDb();
        await db.execute(
            'UPDATE pending_actions SET status = ? WHERE id = ?',
            [status, id]
        );
        return { id, status };
    }
}

module.exports = PendingActionRepository;
