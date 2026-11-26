// tests/unit/TaskService.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const TaskService = require('../../src/assistant/services/TaskService');
const TaskRepository = require('../../src/assistant/repositories/TaskRepository');

function createMockTaskDeps() {
    const tasks = [], steps = [], createdReminders = [];
    const cancelledTaskIds = [];
    let tId = 1, sId = 1;
    const taskRepo = {
        async createTask(d) {
            const r = {
                id: tId++,
                course_id: d.course_id || null,
                title: d.title,
                type: d.type || 'individu',
                deadline_at: d.deadline_at,
                status: d.status || 'belum',
                progress_pct: d.progress_pct !== undefined ? d.progress_pct : 0,
                notes: d.notes || null,
                steps: []
            };
            tasks.push(r);
            return r;
        },
        async findTaskById(id) {
            const t = tasks.find(x => x.id === id);
            return t ? { ...t, steps: steps.filter(s => s.task_id === id) } : null;
        },
        async listTasks() {
            return tasks.map(t => ({ ...t, steps: steps.filter(s => s.task_id === t.id) }));
        },
        async updateTask(id, patch) {
            const t = tasks.find(x => x.id === id);
            if (t) Object.assign(t, patch);
            return t ? { ...t, steps: steps.filter(s => s.task_id === id) } : null;
        },
        async deleteTask(id) {
            const idx = tasks.findIndex(x => x.id === id);
            if (idx !== -1) {
                tasks.splice(idx, 1);
                return true;
            }
            return false;
        },
        async addStep(taskId, s) {
            const r = {
                id: sId++,
                task_id: taskId,
                title: s.title,
                assignee: s.assignee || null,
                target_date: s.target_date || null,
                is_done: s.is_done ? 1 : 0,
                sort_order: s.sort_order !== undefined ? s.sort_order : 0
            };
            steps.push(r);
            return r;
        },
        async toggleStep(stepId, isDone) {
            const s = steps.find(x => x.id === stepId);
            if (s) s.is_done = isDone ? 1 : 0;
            return s || null;
        },
        async updateStep(stepId, patch) {
            const s = steps.find(x => x.id === stepId);
            if (s) Object.assign(s, patch);
            return s || null;
        },
        async listSteps(taskId) {
            return steps.filter(s => s.task_id === taskId);
        }
    };
    const reminderRepo = {
        async createBulk(rows) {
            createdReminders.push(...rows);
            return rows;
        },
        async cancelByTaskId(taskId) {
            cancelledTaskIds.push(taskId);
            return true;
        }
    };
    return { taskRepo, reminderRepo, createdReminders, cancelledTaskIds, tasks, steps };
}

test('TaskService detects stacked deadlines within +/- 2 days and schedules default reminders', async () => {
    const { taskRepo, reminderRepo, createdReminders } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);

    const d1 = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const d2 = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const t1 = await svc.createTask({ title: 'Makalah AI', deadline_at: `${d1}T23:59:00+07:00`, type: 'individu' });
    assert.equal(t1.stackedDeadlines.length, 0);
    assert.equal(createdReminders.length, 3); // H-3, H-1, H-3h (for future deadline)
    assert.equal(t1.task.title, 'Makalah AI');
    assert.equal(t1.title, 'Makalah AI');

    const t2 = await svc.createTask({ title: 'Quiz Basdat', deadline_at: `${d2}T10:00:00+07:00`, type: 'kuis' });
    assert.equal(t2.stackedDeadlines.length, 1);
    assert.equal(t2.stackedDeadlines[0].title, 'Makalah AI');
});

test('TaskService tracks group assignees and auto-calculates progress from steps', async () => {
    const { taskRepo, reminderRepo, cancelledTaskIds } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);
    const { task } = await svc.createTask({ title: 'Proyek Web', deadline_at: '2026-11-25T20:00:00+07:00', type: 'kelompok' });

    const added = await svc.addTaskSteps(task.id, [
        { title: 'Backend API', assignee: 'Putra', target_date: '2026-11-22' },
        { title: 'UI Halaman Login', assignee: 'Budi', target_date: '2026-11-23' }
    ]);
    assert.equal(added.length, 2);
    assert.equal(added[0].assignee, 'Putra');
    assert.equal(added[1].assignee, 'Budi');

    const updated = await svc.updateProgress({ taskId: task.id, stepId: added[0].id, stepDone: true });
    assert.equal(updated.progress_pct, 50);
    assert.equal(updated.status, 'dikerjain');

    const completed = await svc.updateProgress({ taskId: task.id, stepId: added[1].id, stepDone: true });
    assert.equal(completed.progress_pct, 100);
    assert.equal(completed.status, 'selesai');
    assert.ok(cancelledTaskIds.includes(task.id));
});

test('TaskService: markTaskDone sets status to selesai, progress to 100%, and cancels pending reminders', async () => {
    const { taskRepo, reminderRepo, cancelledTaskIds } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);

    const { task } = await svc.createTask({ title: 'Tugas Mandiri', deadline_at: '2026-11-28T23:59:00+07:00' });
    await svc.addTaskSteps(task.id, [{ title: 'Bab 1' }, { title: 'Bab 2' }]);

    const done = await svc.markTaskDone(task.id);
    assert.equal(done.status, 'selesai');
    assert.equal(done.progress_pct, 100);
    assert.ok(cancelledTaskIds.includes(task.id));

    const steps = await taskRepo.listSteps(task.id);
    assert.equal(steps.length, 2);
    assert.ok(steps.every(s => s.is_done === 1));
});

test('TaskService: applyConfirmedTaskEdit updates task and cancels reminders if status becomes selesai', async () => {
    const { taskRepo, reminderRepo, cancelledTaskIds } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);

    const { task } = await svc.createTask({ title: 'Draft Paper', deadline_at: '2026-11-29T23:59:00+07:00' });
    const edited = await svc.applyConfirmedTaskEdit({ taskId: task.id, title: 'Draft Paper Final', status: 'selesai' });

    assert.equal(edited.title, 'Draft Paper Final');
    assert.equal(edited.status, 'selesai');
    assert.ok(cancelledTaskIds.includes(task.id));
});

test('TaskService: applyConfirmedTaskDelete deletes task and cancels pending reminders', async () => {
    const { taskRepo, reminderRepo, cancelledTaskIds } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);

    const { task } = await svc.createTask({ title: 'Task to Delete', deadline_at: '2026-11-30T23:59:00+07:00' });
    const delResult = await svc.applyConfirmedTaskDelete(task.id);

    assert.equal(delResult, true);
    assert.ok(cancelledTaskIds.includes(task.id));
    const notFound = await taskRepo.findTaskById(task.id);
    assert.equal(notFound, null);
});

test('TaskService: getUpcomingTasks returns non-completed tasks within timeframe sorted by deadline', async () => {
    const { taskRepo, reminderRepo } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);

    // Assume current test date is 2026-11-14
    await svc.createTask({ title: 'Task Far Away', deadline_at: '2026-12-15T10:00:00+07:00' });
    await svc.createTask({ title: 'Task Soon 2', deadline_at: '2026-11-18T10:00:00+07:00' });
    await svc.createTask({ title: 'Task Soon 1', deadline_at: '2026-11-16T10:00:00+07:00' });
    const { task: finished } = await svc.createTask({ title: 'Task Already Done', deadline_at: '2026-11-15T10:00:00+07:00' });
    await svc.markTaskDone(finished.id);

    const upcoming = await svc.getUpcomingTasks(7);
    assert.equal(upcoming.length, 2);
    assert.equal(upcoming[0].title, 'Task Soon 1');
    assert.equal(upcoming[1].title, 'Task Soon 2');
});

test('TaskService: getUpcomingTasks excludes tasks with null or missing deadline_at', async () => {
    const { taskRepo, reminderRepo } = createMockTaskDeps();
    const svc = new TaskService(taskRepo, reminderRepo);

    await svc.createTask({ title: 'No Deadline Task', deadline_at: null });
    await svc.createTask({ title: 'Upcoming Task', deadline_at: '2026-11-16T10:00:00+07:00' });

    const upcoming = await svc.getUpcomingTasks(7);
    assert.equal(upcoming.length, 1);
    assert.equal(upcoming[0].title, 'Upcoming Task');
});

test('TaskService handles optional null reminderRepo gracefully', async () => {
    const { taskRepo } = createMockTaskDeps();
    const svcNoReminder = new TaskService(taskRepo, null);

    const res = await svcNoReminder.createTask({ title: 'No Reminder Task', deadline_at: '2026-11-20T23:59:00+07:00' });
    assert.equal(res.remindersCreated.length, 0);
    assert.equal(res.task.title, 'No Reminder Task');

    const done = await svcNoReminder.markTaskDone(res.task.id);
    assert.equal(done.status, 'selesai');

    const del = await svcNoReminder.applyConfirmedTaskDelete(res.task.id);
    assert.equal(del, true);
});

test('TaskRepository executes expected SQL queries against dbPool', async () => {
    const queries = [];
    const mockDb = {
        async execute(sql, params) {
            queries.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
            if (sql.includes('INSERT INTO tasks')) {
                return [{ insertId: 10, affectedRows: 1 }];
            }
            if (sql.includes('SELECT * FROM tasks WHERE id = ?')) {
                return [[{
                    id: 10,
                    course_id: 1,
                    title: 'Tugas 1',
                    type: 'individu',
                    deadline_at: '2026-11-20 23:59:00',
                    status: 'belum',
                    progress_pct: 0,
                    notes: 'catatan'
                }]];
            }
            if (sql.includes('SELECT * FROM tasks')) {
                return [[{
                    id: 10,
                    course_id: 1,
                    title: 'Tugas 1',
                    type: 'individu',
                    deadline_at: '2026-11-20 23:59:00',
                    status: 'belum',
                    progress_pct: 0,
                    notes: 'catatan'
                }]];
            }
            if (sql.includes('INSERT INTO task_steps')) {
                return [{ insertId: 100, affectedRows: 1 }];
            }
            if (sql.includes('SELECT * FROM task_steps WHERE id = ?')) {
                return [[{ id: 100, task_id: 10, title: 'Step 1', assignee: 'Putra', target_date: '2026-11-18', is_done: 1, sort_order: 0 }]];
            }
            if (sql.includes('SELECT * FROM task_steps WHERE task_id = ?')) {
                return [[{ id: 100, task_id: 10, title: 'Step 1', assignee: 'Putra', target_date: '2026-11-18', is_done: 0, sort_order: 0 }]];
            }
            if (sql.includes('SELECT * FROM task_steps WHERE task_id IN')) {
                return [[{ id: 100, task_id: 10, title: 'Step 1', assignee: 'Putra', target_date: '2026-11-18', is_done: 0, sort_order: 0 }]];
            }
            if (sql.includes('SELECT * FROM task_steps ORDER BY')) {
                return [[{ id: 100, task_id: 10, title: 'Step 1', assignee: 'Putra', target_date: '2026-11-18', is_done: 0, sort_order: 0 }]];
            }
            return [{ affectedRows: 1 }];
        }
    };

    const repo = new TaskRepository(mockDb);

    const task = await repo.createTask({
        course_id: 1,
        title: 'Tugas 1',
        type: 'individu',
        deadline_at: '2026-11-20 23:59:00',
        status: 'belum',
        progress_pct: 0,
        notes: 'catatan'
    });
    assert.equal(task.id, 10);
    assert.equal(task.title, 'Tugas 1');

    const step = await repo.addStep(10, {
        title: 'Step 1',
        assignee: 'Putra',
        target_date: '2026-11-18',
        sort_order: 0
    });
    assert.equal(step.id, 100);

    const steps = await repo.listSteps(10);
    assert.equal(steps.length, 1);

    const toggled = await repo.toggleStep(100, true);
    assert.equal(toggled.is_done, 1);

    const found = await repo.findTaskById(10);
    assert.equal(found.id, 10);
    assert.equal(found.steps.length, 1);

    const list = await repo.listTasks();
    assert.equal(list.length, 1);
    assert.equal(list[0].steps.length, 1);

    const updated = await repo.updateTask(10, { progress_pct: 50 });
    assert.equal(updated.id, 10);

    const deleted = await repo.deleteTask(10);
    assert.equal(deleted, true);
});

test('TaskRepository.listTasks filters task_steps by task_id IN (...) and skips task_steps if tasks query returns empty', async () => {
    const queries = [];
    let returnTasks = [{ id: 101 }, { id: 102 }];
    const mockDb = {
        async execute(sql, params) {
            queries.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
            if (sql.includes('SELECT * FROM tasks')) {
                return [returnTasks];
            }
            if (sql.includes('SELECT * FROM task_steps WHERE task_id IN')) {
                return [[
                    { id: 1, task_id: 101, title: 'Step A', sort_order: 0 },
                    { id: 2, task_id: 102, title: 'Step B', sort_order: 0 }
                ]];
            }
            return [[]];
        }
    };

    const repo = new TaskRepository(mockDb);

    // 1. Non-empty tasks
    const tasks = await repo.listTasks();
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0].steps.length, 1);
    assert.equal(tasks[1].steps.length, 1);

    const stepQuery = queries.find(q => q.sql.includes('WHERE task_id IN (?, ?)'));
    assert.ok(stepQuery, 'Expected task_steps query with placeholders');
    assert.deepEqual(stepQuery.params, [101, 102]);

    // 2. Empty tasks -> should skip task_steps query completely
    queries.length = 0;
    returnTasks = [];
    const emptyTasks = await repo.listTasks();
    assert.equal(emptyTasks.length, 0);
    assert.equal(queries.length, 1);
    assert.ok(queries[0].sql.includes('SELECT * FROM tasks'));
    assert.ok(!queries.some(q => q.sql.includes('task_steps')), 'Should not query task_steps when tasks is empty');
});

