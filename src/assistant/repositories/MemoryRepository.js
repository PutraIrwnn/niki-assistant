/**
 * MemoryRepository: MySQL persistence for long-term user facts and preferences
 */

function normalizeKey(raw) {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 120);
}

class MemoryRepository {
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

    async ensureTable() {
        const db = this.getDb();
        await db.execute(
            `CREATE TABLE IF NOT EXISTS user_memories (
                id INT AUTO_INCREMENT PRIMARY KEY,
                fact_key VARCHAR(120) NOT NULL UNIQUE,
                category VARCHAR(50) NOT NULL DEFAULT 'umum',
                fact_value TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                INDEX idx_memories_category (category)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
        );
    }

    async _execWithAutoTable(fn) {
        try {
            return await fn();
        } catch (err) {
            if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146)) {
                await this.ensureTable();
                return await fn();
            }
            throw err;
        }
    }

    async upsertMemory({ key, category = 'umum', value }) {
        const db = this.getDb();
        const factKey = normalizeKey(key);
        const cleanCategory = String(category || 'umum').trim().toLowerCase().slice(0, 50) || 'umum';
        const factValue = String(value || '').trim();

        return this._execWithAutoTable(async () => {
            const [result] = await db.execute(
                `INSERT INTO user_memories (fact_key, category, fact_value)
                 VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                   category = VALUES(category),
                   fact_value = VALUES(fact_value)`,
                [factKey, cleanCategory, factValue]
            );
            return {
                id: result.insertId || null,
                fact_key: factKey,
                category: cleanCategory,
                fact_value: factValue
            };
        });
    }

    async listAll(limit = 50) {
        const db = this.getDb();
        const raw = parseInt(limit, 10);
        const safeLimit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 100) : 50;

        return this._execWithAutoTable(async () => {
            const [rows] = await db.execute(
                `SELECT id, fact_key, category, fact_value, updated_at
                 FROM user_memories
                 ORDER BY updated_at DESC, id DESC
                 LIMIT ${safeLimit}`
            );
            return rows || [];
        });
    }

    async search(query, limit = 20) {
        const db = this.getDb();
        const raw = parseInt(limit, 10);
        const safeLimit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 100) : 20;
        const like = `%${String(query || '').trim()}%`;

        return this._execWithAutoTable(async () => {
            const [rows] = await db.execute(
                `SELECT id, fact_key, category, fact_value, updated_at
                 FROM user_memories
                 WHERE fact_key LIKE ? OR category LIKE ? OR fact_value LIKE ?
                 ORDER BY updated_at DESC, id DESC
                 LIMIT ${safeLimit}`,
                [like, like, like]
            );
            return rows || [];
        });
    }

    async deleteByKeyOrId({ id = null, key = null } = {}) {
        const db = this.getDb();
        return this._execWithAutoTable(async () => {
            if (id) {
                const [result] = await db.execute('DELETE FROM user_memories WHERE id = ?', [id]);
                return (result.affectedRows || 0) > 0;
            }
            const factKey = normalizeKey(key);
            if (!factKey) return false;
            const [result] = await db.execute('DELETE FROM user_memories WHERE fact_key = ?', [factKey]);
            return (result.affectedRows || 0) > 0;
        });
    }
}

module.exports = MemoryRepository;
module.exports.normalizeKey = normalizeKey;
