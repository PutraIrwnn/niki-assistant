/**
 * ChatHistoryRepository: MySQL persistence for short-term assistant conversation history
 */

const VALID_ROLES = ['user', 'model'];

class ChatHistoryRepository {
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
     * Appends a message turn to assistant_messages
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async append(data = {}) {
        const db = this.getDb();
        const chatJid = data.chat_jid || data.chatJid;
        const role = data.role;
        if (!VALID_ROLES.includes(role)) {
            throw new Error(`Invalid chat role: ${role}`);
        }
        const message = String(data.message ?? '');
        const waMessageId = data.wa_message_id !== undefined
            ? data.wa_message_id
            : (data.waMessageId !== undefined ? data.waMessageId : null);

        const [result] = await db.execute(
            `INSERT INTO assistant_messages (chat_jid, role, message, wa_message_id)
             VALUES (?, ?, ?, ?)`,
            [chatJid, role, message, waMessageId]
        );

        return {
            id: result.insertId,
            chat_jid: chatJid,
            role,
            message,
            wa_message_id: waMessageId
        };
    }

    /**
     * Lists recent messages for a chat in chronological order (oldest -> newest).
     * Inlines positive integer LIMIT to avoid MySQL error 1210.
     * @param {string} chatJid
     * @param {number} [limit=12]
     * @returns {Promise<Array<Object>>}
     */
    async listRecent(chatJid, limit = 12) {
        const db = this.getDb();
        const raw = parseInt(limit, 10);
        const parsedLimit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 100) : 12;

        const [rows] = await db.execute(
            `SELECT * FROM assistant_messages WHERE chat_jid = ? ORDER BY id DESC LIMIT ${parsedLimit}`,
            [chatJid]
        );

        return (rows || []).slice().reverse();
    }
}

module.exports = ChatHistoryRepository;
