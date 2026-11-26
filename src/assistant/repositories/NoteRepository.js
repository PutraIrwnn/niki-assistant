/**
 * NoteRepository: MySQL persistence for quick notes ("Titip Ingat")
 */

class NoteRepository {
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
     * Creates a new note
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async createNote(data) {
        const db = this.getDb();
        const courseId = data.course_id !== undefined ? data.course_id : (data.courseId !== undefined ? data.courseId : null);
        const content = data.content;
        const tags = data.tags || null;

        const [result] = await db.execute(
            'INSERT INTO notes (course_id, content, tags) VALUES (?, ?, ?)',
            [courseId, content, tags]
        );

        return {
            id: result.insertId,
            course_id: courseId,
            content,
            tags
        };
    }

    /**
     * Finds note by ID
     * @param {number} id
     * @returns {Promise<Object|null>}
     */
    async findNoteById(id) {
        const db = this.getDb();
        const [rows] = await db.execute('SELECT * FROM notes WHERE id = ?', [id]);
        if (!rows || rows.length === 0) {
            return null;
        }
        return rows[0];
    }

    /**
     * Searches notes by keyword matching content or tags
     * @param {string} query
     * @returns {Promise<Array<Object>>}
     */
    async searchNotes(query) {
        const db = this.getDb();
        const pattern = `%${query}%`;
        const [rows] = await db.execute(
            'SELECT * FROM notes WHERE content LIKE ? OR tags LIKE ? ORDER BY id DESC',
            [pattern, pattern]
        );
        return rows || [];
    }

    /**
     * Lists recent notes
     * @param {number} [limit=20]
     * @returns {Promise<Array<Object>>}
     */
    async listRecent(limit = 20) {
        const db = this.getDb();
        const rawLimit = parseInt(limit, 10);
        const parsedLimit = Number.isInteger(rawLimit) && rawLimit >= 1 ? rawLimit : 20;
        const [rows] = await db.execute(
            `SELECT * FROM notes ORDER BY id DESC LIMIT ${parsedLimit}`
        );
        return rows || [];
    }

    /**
     * Updates an existing note
     * @param {number} id
     * @param {Object} updates
     * @returns {Promise<Object|null>}
     */
    async updateNote(id, updates = {}) {
        const db = this.getDb();
        const fields = [];
        const values = [];

        const mapping = {
            course_id: ['course_id', 'courseId'],
            content: ['content'],
            tags: ['tags']
        };

        for (const [col, keys] of Object.entries(mapping)) {
            for (const key of keys) {
                if (updates[key] !== undefined) {
                    fields.push(`${col} = ?`);
                    values.push(updates[key]);
                    break;
                }
            }
        }

        if (fields.length > 0) {
            values.push(id);
            await db.execute(
                `UPDATE notes SET ${fields.join(', ')} WHERE id = ?`,
                values
            );
        }

        return this.findNoteById(id);
    }

    /**
     * Deletes a note by ID
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async deleteNote(id) {
        const db = this.getDb();
        const [result] = await db.execute('DELETE FROM notes WHERE id = ?', [id]);
        return result.affectedRows > 0;
    }
}

module.exports = NoteRepository;
