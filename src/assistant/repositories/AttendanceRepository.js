/**
 * AttendanceRepository: MySQL persistence for attendance logs
 */

class AttendanceRepository {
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
     * Finds attendance log by ID
     * @param {number} id
     * @returns {Promise<Object|null>}
     */
    async findLogById(id) {
        const db = this.getDb();
        const [rows] = await db.execute('SELECT * FROM attendance_logs WHERE id = ?', [id]);
        if (!rows || rows.length === 0) {
            return null;
        }
        return rows[0];
    }

    /**
     * Upserts an attendance log for (course_id, log_date).
     * Since idx_attendance_course_date is a regular index (not UNIQUE),
     * we select-then-update or insert, using null-safe <=> for course_id.
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async upsertLog(data) {
        const db = this.getDb();
        const courseId = data.course_id !== undefined ? data.course_id : (data.courseId !== undefined ? data.courseId : null);
        const logDate = data.log_date || data.date;
        const status = data.status;
        const note = data.note !== undefined ? data.note : null;

        if (!logDate) {
            throw new Error('Date is required for attendance log');
        }
        if (!status) {
            throw new Error('Status is required for attendance log');
        }

        const [existing] = await db.execute(
            'SELECT * FROM attendance_logs WHERE course_id <=> ? AND log_date = ? LIMIT 1',
            [courseId, logDate]
        );

        if (existing && existing.length > 0) {
            const logId = existing[0].id;
            const updatedNote = data.note !== undefined ? data.note : (existing[0].note !== undefined ? existing[0].note : null);
            await db.execute(
                'UPDATE attendance_logs SET status = ?, note = ? WHERE id = ?',
                [status, updatedNote, logId]
            );
            return {
                id: logId,
                course_id: courseId,
                log_date: logDate,
                status,
                note: updatedNote
            };
        }

        const [result] = await db.execute(
            'INSERT INTO attendance_logs (course_id, log_date, status, note) VALUES (?, ?, ?, ?)',
            [courseId, logDate, status, note]
        );

        return {
            id: result.insertId,
            course_id: courseId,
            log_date: logDate,
            status,
            note
        };
    }

    /**
     * Lists attendance logs by date range with optional course filtering
     * @param {string} startDate - YYYY-MM-DD
     * @param {string} endDate - YYYY-MM-DD
     * @param {number} [courseId=null]
     * @returns {Promise<Array<Object>>}
     */
    async listByDateRange(startDate, endDate, courseId = null) {
        const db = this.getDb();
        let sql = 'SELECT a.*, c.name AS course_name FROM attendance_logs a LEFT JOIN courses c ON a.course_id = c.id WHERE a.log_date >= ? AND a.log_date <= ?';
        const params = [startDate, endDate];

        if (courseId !== null && courseId !== undefined) {
            sql += ' AND a.course_id = ?';
            params.push(courseId);
        }

        sql += ' ORDER BY a.log_date DESC, a.id DESC';

        const [rows] = await db.execute(sql, params);
        return rows || [];
    }

    /**
     * Lists attendance logs for a specific course
     * @param {number} courseId
     * @param {number} [limit=50]
     * @returns {Promise<Array<Object>>}
     */
    async listByCourse(courseId, limit = 50) {
        const db = this.getDb();
        const rawLimit = parseInt(limit, 10);
        const parsedLimit = Number.isInteger(rawLimit) && rawLimit >= 1 ? rawLimit : 50;
        const [rows] = await db.execute(
            `SELECT * FROM attendance_logs WHERE course_id = ? ORDER BY log_date DESC LIMIT ${parsedLimit}`,
            [courseId]
        );
        return rows || [];
    }
}

module.exports = AttendanceRepository;
