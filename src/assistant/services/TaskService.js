/**
 * TaskService: Handles tasks, progress, sub-steps (Anti-SKS & Group Tracker),
 * deadline-stacking warnings, and default reminder generation.
 */

const { getNowWib, parseDateTimeWib, formatDateWib } = require('../utils/time');

class TaskService {
    /**
     * @param {Object} taskRepo - TaskRepository instance
     * @param {Object} [reminderRepo=null] - Optional ReminderRepository instance
     */
    constructor(taskRepo, reminderRepo = null) {
        if (!taskRepo) {
            throw new Error('taskRepo is required for TaskService');
        }
        this.taskRepo = taskRepo;
        this.reminderRepo = reminderRepo;
    }

    /**
     * Creates a new task, checks for deadline stacking (+/- 2 days),
     * and generates default reminders (-72h, -24h, -3h) strictly > now.
     * @param {Object} input
     * @returns {Promise<Object>} Object containing { task, stackedDeadlines, remindersCreated, ...task }
     */
    async createTask(input) {
        const taskData = {
            course_id: input.course_id !== undefined ? input.course_id : (input.courseId !== undefined ? input.courseId : null),
            title: input.title,
            type: input.type || 'individu',
            deadline_at: input.deadline_at || input.deadlineAt,
            status: input.status || 'belum',
            progress_pct: input.progress_pct !== undefined ? input.progress_pct : (input.progressPct !== undefined ? input.progressPct : 0),
            notes: input.notes || null
        };

        const createdTask = await this.taskRepo.createTask(taskData);
        const stackedDeadlines = await this.detectStackedDeadlines(createdTask.deadline_at, createdTask.id);

        const now = getNowWib();
        const deadlineDate = parseDateTimeWib(createdTask.deadline_at);
        const offsetsHours = [72, 24, 3];
        const reminderRows = [];

        for (const offset of offsetsHours) {
            const remindAt = new Date(deadlineDate.getTime() - offset * 60 * 60 * 1000);
            if (remindAt > now) {
                reminderRows.push({
                    task_id: createdTask.id,
                    type: 'task_deadline',
                    remind_at: remindAt,
                    expires_at: deadlineDate,
                    status: 'pending',
                    payload: {
                        task_id: createdTask.id,
                        title: createdTask.title,
                        deadline_at: createdTask.deadline_at,
                        offset_hours: offset
                    }
                });
            }
        }

        let remindersCreated = [];
        if (reminderRows.length > 0 && this.reminderRepo && typeof this.reminderRepo.createBulk === 'function') {
            remindersCreated = await this.reminderRepo.createBulk(reminderRows);
        }

        return {
            ...createdTask,
            task: createdTask,
            stackedDeadlines,
            remindersCreated
        };
    }

    /**
     * Detects open tasks with deadlines within +/- 2 days of deadlineAt
     * @param {Date|string} deadlineAt
     * @param {number} [excludeTaskId=null]
     * @returns {Promise<Array<Object>>}
     */
    async detectStackedDeadlines(deadlineAt, excludeTaskId = null) {
        if (!deadlineAt) {
            return [];
        }

        const targetDate = parseDateTimeWib(deadlineAt);
        const targetMs = targetDate.getTime();
        const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
        const targetDateStr = formatDateWib(targetDate);
        const targetUtcMidnight = new Date(`${targetDateStr}T00:00:00Z`).getTime();

        const allTasks = await this.taskRepo.listTasks();

        return allTasks.filter(t => {
            if (excludeTaskId && t.id === excludeTaskId) {
                return false;
            }
            if (t.status === 'selesai') {
                return false;
            }
            if (!t.deadline_at) {
                return false;
            }

            const taskDate = parseDateTimeWib(t.deadline_at);
            const taskMs = taskDate.getTime();
            const diffMs = Math.abs(taskMs - targetMs);

            if (diffMs <= TWO_DAYS_MS) {
                return true;
            }

            const taskDateStr = formatDateWib(taskDate);
            const taskUtcMidnight = new Date(`${taskDateStr}T00:00:00Z`).getTime();
            const dayDiff = Math.abs(targetUtcMidnight - taskUtcMidnight) / (24 * 60 * 60 * 1000);

            return dayDiff <= 2;
        });
    }

    /**
     * Adds sub-steps (breakdown) to a task, supporting assignees and target dates
     * @param {number} taskId
     * @param {Array<Object>} steps
     * @returns {Promise<Array<Object>>}
     */
    async addTaskSteps(taskId, steps = []) {
        const results = [];
        let order = 0;
        for (const s of steps) {
            const stepData = {
                title: s.title,
                assignee: s.assignee || null,
                target_date: s.target_date || s.targetDate || null,
                is_done: s.is_done ? 1 : 0,
                sort_order: s.sort_order !== undefined ? s.sort_order : (s.sortOrder !== undefined ? s.sortOrder : order++)
            };
            const added = await this.taskRepo.addStep(taskId, stepData);
            results.push(added);
        }
        return results;
    }

    /**
     * Updates task progress either directly or via sub-step toggle,
     * auto-calculating progress percentage and status if steps exist.
     * Cancels pending reminders when task reaches 'selesai'.
     * @param {Object} params
     * @param {number} params.taskId
     * @param {string} [params.status]
     * @param {number} [params.progressPct]
     * @param {number} [params.progress_pct]
     * @param {number} [params.stepId]
     * @param {boolean} [params.stepDone]
     * @returns {Promise<Object>}
     */
    async updateProgress({ taskId, status, progressPct, progress_pct, stepId, stepDone }) {
        if (!taskId) {
            throw new Error('taskId is required for updateProgress');
        }

        if (stepId !== undefined) {
            await this.taskRepo.toggleStep(stepId, Boolean(stepDone));
        }

        const steps = await this.taskRepo.listSteps(taskId);
        let newProgressPct = progressPct !== undefined ? progressPct : progress_pct;
        let newStatus = status;

        if (steps && steps.length > 0) {
            const doneCount = steps.filter(s => s.is_done === 1 || s.is_done === true).length;
            const autoPct = Math.round((doneCount / steps.length) * 100);

            if (newProgressPct === undefined) {
                newProgressPct = autoPct;
            }
            if (newStatus === undefined) {
                if (autoPct === 100) {
                    newStatus = 'selesai';
                } else if (autoPct > 0) {
                    newStatus = 'dikerjain';
                } else {
                    newStatus = 'belum';
                }
            }
        }

        const patch = {};
        if (newStatus !== undefined) patch.status = newStatus;
        if (newProgressPct !== undefined) patch.progress_pct = newProgressPct;

        if (Object.keys(patch).length > 0) {
            await this.taskRepo.updateTask(taskId, patch);
        }

        if (newStatus === 'selesai' && this.reminderRepo && typeof this.reminderRepo.cancelByTaskId === 'function') {
            await this.reminderRepo.cancelByTaskId(taskId);
        }

        return await this.taskRepo.findTaskById(taskId);
    }

    /**
     * Marks a task as done (status: 'selesai', progress_pct: 100),
     * marks all sub-steps as done, and cancels pending reminders.
     * @param {number} taskId
     * @returns {Promise<Object>}
     */
    async markTaskDone(taskId) {
        if (!taskId) {
            throw new Error('taskId is required for markTaskDone');
        }

        if (typeof this.taskRepo.findTaskById === 'function') {
            const existing = await this.taskRepo.findTaskById(taskId);
            if (!existing) {
                return null;
            }
        }

        const steps = await this.taskRepo.listSteps(taskId);
        if (steps && steps.length > 0) {
            for (const s of steps) {
                if (!s.is_done) {
                    await this.taskRepo.toggleStep(s.id, true);
                }
            }
        }

        await this.taskRepo.updateTask(taskId, {
            status: 'selesai',
            progress_pct: 100
        });

        if (this.reminderRepo && typeof this.reminderRepo.cancelByTaskId === 'function') {
            await this.reminderRepo.cancelByTaskId(taskId);
        }

        return await this.taskRepo.findTaskById(taskId);
    }

    /**
     * Applies a confirmed edit action on a task
     * @param {Object} payload
     * @returns {Promise<Object>}
     */
    async applyConfirmedTaskEdit(payload) {
        const id = payload.taskId || payload.id;
        if (!id) {
            throw new Error('Task ID is required for applyConfirmedTaskEdit');
        }

        const updates = payload.updates ? { ...payload.updates } : { ...payload };
        delete updates.taskId;
        delete updates.id;

        const updated = await this.taskRepo.updateTask(id, updates);

        if (updates.status === 'selesai' && this.reminderRepo && typeof this.reminderRepo.cancelByTaskId === 'function') {
            await this.reminderRepo.cancelByTaskId(id);
        }

        return updated;
    }

    /**
     * Applies a confirmed delete action on a task, cancelling associated reminders
     * @param {number|Object} taskId
     * @returns {Promise<boolean>}
     */
    async applyConfirmedTaskDelete(taskId) {
        const id = typeof taskId === 'object' && taskId !== null ? (taskId.taskId || taskId.id) : taskId;
        if (!id) {
            throw new Error('Task ID is required for applyConfirmedTaskDelete');
        }

        if (this.reminderRepo && typeof this.reminderRepo.cancelByTaskId === 'function') {
            await this.reminderRepo.cancelByTaskId(id);
        }

        return await this.taskRepo.deleteTask(id);
    }

    /**
     * Gets upcoming open tasks within daysAhead, sorted by deadline ascending
     * @param {number} [daysAhead=7]
     * @returns {Promise<Array<Object>>}
     */
    async getUpcomingTasks(daysAhead = 7) {
        const now = getNowWib();
        const cutoff = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
        const allTasks = await this.taskRepo.listTasks();

        return allTasks
            .filter(t => t.status !== 'selesai' && t.deadline_at && parseDateTimeWib(t.deadline_at) <= cutoff)
            .sort((a, b) => parseDateTimeWib(a.deadline_at) - parseDateTimeWib(b.deadline_at));
    }

    /**
     * Lists tasks with optional inclusion of completed tasks, sorted by deadline ascending.
     * @param {Object} [options]
     * @param {boolean} [options.includeCompleted=false]
     * @returns {Promise<Array<Object>>}
     */
    async listOpenTasks({ includeCompleted = false } = {}) {
        const allTasks = await this.taskRepo.listTasks();
        return allTasks
            .filter(t => includeCompleted || t.status !== 'selesai')
            .sort((a, b) => {
                if (!a.deadline_at && !b.deadline_at) return 0;
                if (!a.deadline_at) return 1;
                if (!b.deadline_at) return -1;
                return parseDateTimeWib(a.deadline_at) - parseDateTimeWib(b.deadline_at);
            });
    }

    /**
     * Finds open tasks matching a natural-language query against title, notes, or course name/alias.
     * @param {string} query
     * @param {Array<Object>} [courses=[]]
     * @returns {Promise<Array<Object>>}
     */
    async findOpenTasksByQuery(query, courses = []) {
        const q = String(query || '').trim().toLowerCase();
        if (!q) return [];

        const openTasks = await this.listOpenTasks({ includeCompleted: false });
        if (openTasks.length === 0) return [];

        const exact = openTasks.find(t => String(t.title || '').trim().toLowerCase() === q);
        if (exact) return [exact];

        const courseMap = new Map();
        for (const c of (courses || [])) {
            if (c?.id !== undefined) {
                courseMap.set(c.id, `${c.name || ''} ${c.alias || ''}`.toLowerCase());
            }
        }

        const tokens = q.split(/\s+/).filter(tok => tok.length >= 2);
        return openTasks.filter(t => {
            const haystack = `${t.title || ''} ${t.notes || ''} ${courseMap.get(t.course_id) || ''}`.toLowerCase();
            if (haystack.includes(q)) return true;
            return tokens.length > 0 && tokens.every(tok => haystack.includes(tok));
        });
    }
}

module.exports = TaskService;
