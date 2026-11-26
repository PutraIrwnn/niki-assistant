/**
 * ExpenseRepository: MySQL persistence for daily expense tracking
 */

class ExpenseRepository {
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
            `CREATE TABLE IF NOT EXISTS expenses (
                id INT AUTO_INCREMENT PRIMARY KEY,
                amount BIGINT NOT NULL,
                category VARCHAR(50) NOT NULL DEFAULT 'lainnya',
                description VARCHAR(255) NOT NULL,
                spent_at DATETIME NOT NULL,
                source VARCHAR(30) NOT NULL DEFAULT 'chat',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                INDEX idx_expenses_spent_at (spent_at),
                INDEX idx_expenses_category (category)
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

    async createExpense({ amount, category = 'lainnya', description, spent_at, source = 'chat' }) {
        const db = this.getDb();
        const cleanCategory = String(category || 'lainnya').trim().toLowerCase().slice(0, 50) || 'lainnya';
        const cleanDesc = String(description || '').trim().slice(0, 255);
        const cleanSource = String(source || 'chat').trim().slice(0, 30) || 'chat';

        return this._execWithAutoTable(async () => {
            const [result] = await db.execute(
                `INSERT INTO expenses (amount, category, description, spent_at, source)
                 VALUES (?, ?, ?, ?, ?)`,
                [amount, cleanCategory, cleanDesc, spent_at, cleanSource]
            );
            return {
                id: result.insertId,
                amount,
                category: cleanCategory,
                description: cleanDesc,
                spent_at,
                source: cleanSource
            };
        });
    }

    async listByDateRange(startDate, endDate, category = null, limit = 100) {
        const db = this.getDb();
        const raw = parseInt(limit, 10);
        const safeLimit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 500) : 100;

        return this._execWithAutoTable(async () => {
            let sql = `SELECT * FROM expenses WHERE spent_at >= ? AND spent_at <= ?`;
            const params = [startDate, endDate];
            if (category && String(category).trim()) {
                sql += ` AND category = ?`;
                params.push(String(category).trim().toLowerCase());
            }
            sql += ` ORDER BY spent_at DESC, id DESC LIMIT ${safeLimit}`;
            const [rows] = await db.execute(sql, params);
            return rows || [];
        });
    }

    async deleteById(id) {
        if (!id) return false;
        const db = this.getDb();
        return this._execWithAutoTable(async () => {
            const [result] = await db.execute('DELETE FROM expenses WHERE id = ?', [id]);
            return (result.affectedRows || 0) > 0;
        });
    }
}

module.exports = ExpenseRepository;
