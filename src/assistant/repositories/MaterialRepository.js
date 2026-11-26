/**
 * MaterialRepository: MySQL persistence for course materials vault
 */

class MaterialRepository {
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
     * Creates a new material record
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async create(data) {
        const db = this.getDb();
        const courseId = data.course_id !== undefined ? data.course_id : (data.courseId !== undefined ? data.courseId : null);
        const title = data.title ? String(data.title).slice(0, 255) : '';
        const originalFilename = (data.original_filename || data.originalFilename)
            ? String(data.original_filename || data.originalFilename).slice(0, 255)
            : '';
        const mimeType = (data.mime_type || data.mimeType || 'application/octet-stream').slice(0, 100);
        const filePath = (data.file_path || data.filePath || '').slice(0, 500);
        const sizeBytes = data.size_bytes !== undefined ? data.size_bytes : (data.sizeBytes !== undefined ? data.sizeBytes : 0);

        const [result] = await db.execute(
            'INSERT INTO course_materials (course_id, title, original_filename, mime_type, file_path, size_bytes) VALUES (?, ?, ?, ?, ?, ?)',
            [courseId, title, originalFilename, mimeType, filePath, sizeBytes]
        );

        return {
            id: result.insertId,
            course_id: courseId,
            title,
            original_filename: originalFilename,
            mime_type: mimeType,
            file_path: filePath,
            size_bytes: sizeBytes,
            last_accessed_at: null,
            created_at: new Date()
        };
    }

    async createMaterial(data) {
        return this.create(data);
    }

    /**
     * Finds material by ID
     * @param {number} id
     * @returns {Promise<Object|null>}
     */
    async findById(id) {
        const db = this.getDb();
        const [rows] = await db.execute(
            'SELECT * FROM course_materials WHERE id = ?',
            [id]
        );
        return rows[0] || null;
    }

    async findMaterialById(id) {
        return this.findById(id);
    }

    /**
     * Searches materials with optional courseId and text query.
     * Note: Inlines LIMIT to avoid MySQL error 1210 with prepared statements.
     * @param {Object} [options]
     * @param {number} [options.courseId]
     * @param {string} [options.query]
     * @param {number} [options.limit]
     * @returns {Promise<Array<Object>>}
     */
    async search({ courseId, query, limit = 50 } = {}) {
        const db = this.getDb();
        const parsedLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 100));

        let sql = 'SELECT * FROM course_materials';
        const where = [];
        const params = [];

        if (courseId !== undefined && courseId !== null) {
            where.push('course_id = ?');
            params.push(courseId);
        }

        if (query && typeof query === 'string' && query.trim()) {
            where.push('(title LIKE ? OR original_filename LIKE ?)');
            const wild = `%${query.trim()}%`;
            params.push(wild, wild);
        }

        if (where.length > 0) {
            sql += ' WHERE ' + where.join(' AND ');
        }

        sql += ` ORDER BY created_at DESC LIMIT ${parsedLimit}`;

        const [rows] = await db.execute(sql, params);
        return rows;
    }

    async findMaterials(options) {
        return this.search(options);
    }

    async searchMaterials(options) {
        return this.search(options);
    }

    /**
     * Updates last_accessed_at to current timestamp
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async touchAccessed(id) {
        const db = this.getDb();
        const [result] = await db.execute(
            'UPDATE course_materials SET last_accessed_at = NOW() WHERE id = ?',
            [id]
        );
        return result.affectedRows > 0;
    }

    /**
     * Deletes material record by ID
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async deleteById(id) {
        const db = this.getDb();
        const [result] = await db.execute(
            'DELETE FROM course_materials WHERE id = ?',
            [id]
        );
        return result.affectedRows > 0;
    }

    async deleteMaterial(id) {
        return this.deleteById(id);
    }

    /**
     * Finds stale materials not accessed for olderThanDays
     * @param {number|Date} olderThanDays
     * @returns {Promise<Array<Object>>}
     */
    async findStale(olderThanDays = 30) {
        const db = this.getDb();
        if (olderThanDays instanceof Date) {
            const [rows] = await db.execute(
                'SELECT * FROM course_materials WHERE COALESCE(last_accessed_at, created_at) < ? ORDER BY COALESCE(last_accessed_at, created_at) ASC',
                [olderThanDays]
            );
            return rows;
        }

        const days = Math.max(1, parseInt(olderThanDays, 10) || 30);
        const [rows] = await db.execute(
            'SELECT * FROM course_materials WHERE COALESCE(last_accessed_at, created_at) < DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY COALESCE(last_accessed_at, created_at) ASC',
            [days]
        );
        return rows;
    }

    async listStaleMaterials(olderThanDays) {
        return this.findStale(olderThanDays);
    }
}

module.exports = MaterialRepository;
