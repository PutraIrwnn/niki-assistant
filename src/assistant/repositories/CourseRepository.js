/**
 * CourseRepository: MySQL persistence for courses, schedules, and overrides
 */

class CourseRepository {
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
     * Creates a new course
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async createCourse(data) {
        const db = this.getDb();
        const name = data.name;
        const alias = data.alias || null;
        const sks = data.sks !== undefined ? data.sks : 3;
        const lecturer = data.lecturer || null;
        const active = data.active !== undefined ? data.active : 1;

        const [result] = await db.execute(
            'INSERT INTO courses (name, alias, sks, lecturer, active) VALUES (?, ?, ?, ?, ?)',
            [name, alias, sks, lecturer, active]
        );

        return {
            id: result.insertId,
            name,
            alias,
            sks,
            lecturer,
            active
        };
    }

    /**
     * Updates an existing course
     * @param {number} id
     * @param {Object} updates
     * @returns {Promise<Object|null>}
     */
    async updateCourse(id, updates = {}) {
        const db = this.getDb();
        const fields = [];
        const values = [];
        const allowed = ['name', 'alias', 'sks', 'lecturer', 'active'];

        for (const key of allowed) {
            if (updates[key] !== undefined) {
                fields.push(`${key} = ?`);
                values.push(updates[key]);
            }
        }

        if (fields.length === 0) {
            return this.findCourseByQuery(String(id));
        }

        values.push(id);
        await db.execute(
            `UPDATE courses SET ${fields.join(', ')} WHERE id = ?`,
            values
        );

        return this.findCourseByQuery(String(id));
    }

    /**
     * Adds a weekly schedule slot to a course
     * @param {number} courseId
     * @param {Object} slot
     * @returns {Promise<Object>}
     */
    async addScheduleSlot(courseId, slot) {
        const db = this.getDb();
        const dayOfWeek = slot.day_of_week !== undefined ? slot.day_of_week : slot.dayOfWeek;
        const startTime = slot.start_time || slot.startTime;
        const endTime = slot.end_time || slot.endTime;
        const room = slot.room || null;

        const [result] = await db.execute(
            'INSERT INTO course_schedules (course_id, day_of_week, start_time, end_time, room) VALUES (?, ?, ?, ?, ?)',
            [courseId, dayOfWeek, startTime, endTime, room]
        );

        return {
            id: result.insertId,
            course_id: courseId,
            day_of_week: dayOfWeek,
            start_time: startTime,
            end_time: endTime,
            room
        };
    }

    /**
     * Updates a schedule slot
     * @param {number} scheduleId
     * @param {Object} updates
     * @returns {Promise<Object|null>}
     */
    async updateScheduleSlot(scheduleId, updates = {}) {
        const db = this.getDb();
        const fields = [];
        const values = [];

        if (updates.day_of_week !== undefined || updates.dayOfWeek !== undefined) {
            fields.push('day_of_week = ?');
            values.push(updates.day_of_week !== undefined ? updates.day_of_week : updates.dayOfWeek);
        }
        if (updates.start_time !== undefined || updates.startTime !== undefined) {
            fields.push('start_time = ?');
            values.push(updates.start_time || updates.startTime);
        }
        if (updates.end_time !== undefined || updates.endTime !== undefined) {
            fields.push('end_time = ?');
            values.push(updates.end_time || updates.endTime);
        }
        if (updates.room !== undefined) {
            fields.push('room = ?');
            values.push(updates.room);
        }

        if (fields.length === 0) {
            const [rows] = await db.execute('SELECT * FROM course_schedules WHERE id = ?', [scheduleId]);
            return rows[0] || null;
        }

        values.push(scheduleId);
        await db.execute(
            `UPDATE course_schedules SET ${fields.join(', ')} WHERE id = ?`,
            values
        );

        const [rows] = await db.execute('SELECT * FROM course_schedules WHERE id = ?', [scheduleId]);
        return rows[0] || null;
    }

    /**
     * Lists courses with their associated schedule slots
     * @param {Object} [options]
     * @returns {Promise<Array<Object>>}
     */
    async listCourses(options = {}) {
        const db = this.getDb();
        const activeOnly = options.activeOnly !== false;
        const sql = activeOnly
            ? 'SELECT * FROM courses WHERE active = 1 ORDER BY id ASC'
            : 'SELECT * FROM courses ORDER BY id ASC';

        const [courses] = await db.execute(sql);
        if (!courses || courses.length === 0) {
            return [];
        }

        const [schedules] = await db.execute(
            'SELECT * FROM course_schedules ORDER BY day_of_week ASC, start_time ASC'
        );

        const scheduleMap = new Map();
        for (const s of schedules) {
            if (!scheduleMap.has(s.course_id)) {
                scheduleMap.set(s.course_id, []);
            }
            scheduleMap.get(s.course_id).push(s);
        }

        return courses.map(c => ({
            ...c,
            schedules: scheduleMap.get(c.id) || []
        }));
    }

    /**
     * Finds course by id, alias, or substring of name
     * @param {string|number} q
     * @returns {Promise<Object|null>}
     */
    async findCourseByQuery(q) {
        if (q === null || q === undefined || q === '') return null;
        const db = this.getDb();
        const qStr = String(q).trim();
        const isNumeric = /^\d+$/.test(qStr);

        let courses = [];
        if (isNumeric) {
            const [rows] = await db.execute(
                'SELECT * FROM courses WHERE id = ? LIMIT 1',
                [Number(qStr)]
            );
            courses = rows;
        }

        if (!courses || courses.length === 0) {
            const [rows] = await db.execute(
                'SELECT * FROM courses WHERE LOWER(alias) = LOWER(?) OR LOWER(name) LIKE LOWER(?) ORDER BY active DESC, id ASC LIMIT 1',
                [qStr, `%${qStr}%`]
            );
            courses = rows;
        }

        if (!courses || courses.length === 0) {
            return null;
        }

        const course = courses[0];
        const [schedules] = await db.execute(
            'SELECT * FROM course_schedules WHERE course_id = ? ORDER BY day_of_week ASC, start_time ASC',
            [course.id]
        );

        return {
            ...course,
            schedules: schedules || []
        };
    }

    /**
     * Deletes a course by ID
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async deleteCourse(id) {
        const db = this.getDb();
        await db.execute('DELETE FROM schedule_overrides WHERE course_id = ?', [id]);
        await db.execute('DELETE FROM course_schedules WHERE course_id = ?', [id]);
        const [result] = await db.execute('DELETE FROM courses WHERE id = ?', [id]);
        return (result && result.affectedRows > 0);
    }

    /**
     * Creates a schedule override (cancelled, rescheduled, extra_class)
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async createOverride(data) {
        const db = this.getDb();
        const courseId = data.course_id || data.courseId;
        const scheduleId = data.schedule_id || data.scheduleId || null;
        const overrideDate = data.override_date || data.overrideDate || data.date;
        const type = data.type;
        const newStartTime = data.new_start_time || data.newStartTime || null;
        const newEndTime = data.new_end_time || data.newEndTime || null;
        const newRoom = data.new_room || data.newRoom || null;
        const note = data.note || null;

        const [result] = await db.execute(
            `INSERT INTO schedule_overrides 
             (course_id, schedule_id, override_date, type, new_start_time, new_end_time, new_room, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [courseId, scheduleId, overrideDate, type, newStartTime, newEndTime, newRoom, note]
        );

        return {
            id: result.insertId,
            course_id: courseId,
            schedule_id: scheduleId,
            override_date: overrideDate,
            type,
            new_start_time: newStartTime,
            new_end_time: newEndTime,
            new_room: newRoom,
            note
        };
    }

    /**
     * Lists overrides for a specific date (YYYY-MM-DD)
     * @param {string} dateStr
     * @returns {Promise<Array<Object>>}
     */
    async listOverridesByDate(dateStr) {
        const db = this.getDb();
        const [rows] = await db.execute(
            'SELECT * FROM schedule_overrides WHERE override_date = ? ORDER BY id ASC',
            [dateStr]
        );
        return rows || [];
    }

    /**
     * Deletes an override by ID
     * @param {number} overrideId
     * @returns {Promise<boolean>}
     */
    async deleteOverride(overrideId) {
        const db = this.getDb();
        const [result] = await db.execute(
            'DELETE FROM schedule_overrides WHERE id = ?',
            [overrideId]
        );
        return (result && result.affectedRows > 0);
    }
}

module.exports = CourseRepository;
