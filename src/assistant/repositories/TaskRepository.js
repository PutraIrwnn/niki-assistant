/**
 * TaskRepository: MySQL persistence for tasks and task_steps
 */

class TaskRepository {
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
     * Creates a new task
     * @param {Object} data
     * @returns {Promise<Object>}
     */
    async createTask(data) {
        const db = this.getDb();
        const courseId = data.course_id !== undefined ? data.course_id : (data.courseId !== undefined ? data.courseId : null);
        const title = data.title;
        const type = data.type || 'individu';
        const deadlineAt = data.deadline_at || data.deadlineAt;
        const status = data.status || 'belum';
        const progressPct = data.progress_pct !== undefined ? data.progress_pct : (data.progressPct !== undefined ? data.progressPct : 0);
        const notes = data.notes || null;

        const [result] = await db.execute(
            'INSERT INTO tasks (course_id, title, type, deadline_at, status, progress_pct, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [courseId, title, type, deadlineAt, status, progressPct, notes]
        );

        return {
            id: result.insertId,
            course_id: courseId,
            title,
            type,
            deadline_at: deadlineAt,
            status,
            progress_pct: progressPct,
            notes,
            steps: []
        };
    }

    /**
     * Finds task by ID including its steps
     * @param {number} id
     * @returns {Promise<Object|null>}
     */
    async findTaskById(id) {
        const db = this.getDb();
        const [rows] = await db.execute('SELECT * FROM tasks WHERE id = ?', [id]);
        if (!rows || rows.length === 0) {
            return null;
        }

        const task = { ...rows[0] };
        const [steps] = await db.execute(
            'SELECT * FROM task_steps WHERE task_id = ? ORDER BY sort_order ASC, id ASC',
            [id]
        );
        task.steps = steps || [];
        return task;
    }

    /**
     * Lists tasks with optional filters, ordered by deadline
     * @param {Object} [options]
     * @returns {Promise<Array<Object>>}
     */
    async listTasks(options = {}) {
        const db = this.getDb();
        let sql = 'SELECT * FROM tasks';
        const params = [];
        const clauses = [];

        if (options.status) {
            clauses.push('status = ?');
            params.push(options.status);
        }
        const courseId = options.course_id !== undefined ? options.course_id : options.courseId;
        if (courseId !== undefined && courseId !== null) {
            clauses.push('course_id = ?');
            params.push(courseId);
        }
        if (options.type) {
            clauses.push('type = ?');
            params.push(options.type);
        }

        if (clauses.length > 0) {
            sql += ' WHERE ' + clauses.join(' AND ');
        }
        sql += ' ORDER BY deadline_at ASC, id ASC';

        const [tasks] = await db.execute(sql, params);
        if (!tasks || tasks.length === 0) {
            return [];
        }

        const taskIds = tasks.map(t => t.id);
        const placeholders = taskIds.map(() => '?').join(', ');
        const [steps] = await db.execute(
            `SELECT * FROM task_steps WHERE task_id IN (${placeholders}) ORDER BY sort_order ASC, id ASC`,
            taskIds
        );

        const stepMap = new Map();
        for (const s of steps) {
            if (!stepMap.has(s.task_id)) {
                stepMap.set(s.task_id, []);
            }
            stepMap.get(s.task_id).push(s);
        }

        return tasks.map(t => ({
            ...t,
            steps: stepMap.get(t.id) || []
        }));
    }

    /**
     * Updates an existing task
     * @param {number} id
     * @param {Object} updates
     * @returns {Promise<Object|null>}
     */
    async updateTask(id, updates = {}) {
        const db = this.getDb();
        const fields = [];
        const values = [];

        const mapping = {
            course_id: ['course_id', 'courseId'],
            title: ['title'],
            type: ['type'],
            deadline_at: ['deadline_at', 'deadlineAt'],
            status: ['status'],
            progress_pct: ['progress_pct', 'progressPct'],
            notes: ['notes']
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
                `UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`,
                values
            );
        }

        return this.findTaskById(id);
    }

    /**
     * Deletes a task by ID
     * @param {number} id
     * @returns {Promise<boolean>}
     */
    async deleteTask(id) {
        const db = this.getDb();
        const [result] = await db.execute('DELETE FROM tasks WHERE id = ?', [id]);
        return result.affectedRows > 0;
    }

    /**
     * Adds a sub-step to a task
     * @param {number} taskId
     * @param {Object} step
     * @returns {Promise<Object>}
     */
    async addStep(taskId, step) {
        const db = this.getDb();
        const title = step.title;
        const assignee = step.assignee || null;
        const targetDate = step.target_date || step.targetDate || null;
        const isDone = step.is_done ? 1 : 0;
        const sortOrder = step.sort_order !== undefined ? step.sort_order : (step.sortOrder !== undefined ? step.sortOrder : 0);

        const [result] = await db.execute(
            'INSERT INTO task_steps (task_id, title, assignee, target_date, is_done, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
            [taskId, title, assignee, targetDate, isDone, sortOrder]
        );

        return {
            id: result.insertId,
            task_id: taskId,
            title,
            assignee,
            target_date: targetDate,
            is_done: isDone,
            sort_order: sortOrder
        };
    }

    /**
     * Lists sub-steps for a task
     * @param {number} taskId
     * @returns {Promise<Array<Object>>}
     */
    async listSteps(taskId) {
        const db = this.getDb();
        const [rows] = await db.execute(
            'SELECT * FROM task_steps WHERE task_id = ? ORDER BY sort_order ASC, id ASC',
            [taskId]
        );
        return rows || [];
    }

    /**
     * Toggles or sets step completion status
     * @param {number} stepId
     * @param {boolean|number} isDone
     * @returns {Promise<Object|null>}
     */
    async toggleStep(stepId, isDone) {
        const db = this.getDb();
        const val = isDone ? 1 : 0;
        await db.execute('UPDATE task_steps SET is_done = ? WHERE id = ?', [val, stepId]);
        const [rows] = await db.execute('SELECT * FROM task_steps WHERE id = ?', [stepId]);
        return rows[0] || null;
    }

    /**
     * Updates an existing step
     * @param {number} stepId
     * @param {Object} updates
     * @returns {Promise<Object|null>}
     */
    async updateStep(stepId, updates = {}) {
        const db = this.getDb();
        const fields = [];
        const values = [];

        const mapping = {
            title: ['title'],
            assignee: ['assignee'],
            target_date: ['target_date', 'targetDate'],
            is_done: ['is_done', 'isDone'],
            sort_order: ['sort_order', 'sortOrder']
        };

        for (const [col, keys] of Object.entries(mapping)) {
            for (const key of keys) {
                if (updates[key] !== undefined) {
                    fields.push(`${col} = ?`);
                    values.push(col === 'is_done' ? (updates[key] ? 1 : 0) : updates[key]);
                    break;
                }
            }
        }

        if (fields.length > 0) {
            values.push(stepId);
            await db.execute(
                `UPDATE task_steps SET ${fields.join(', ')} WHERE id = ?`,
                values
            );
        }

        const [rows] = await db.execute('SELECT * FROM task_steps WHERE id = ?', [stepId]);
        return rows[0] || null;
    }
}

module.exports = TaskRepository;
