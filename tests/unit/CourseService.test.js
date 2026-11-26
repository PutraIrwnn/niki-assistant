// tests/unit/CourseService.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const CourseService = require('../../src/assistant/services/CourseService');
const CourseRepository = require('../../src/assistant/repositories/CourseRepository');

function createInMemoryCourseRepo() {
    const courses = [];
    const schedules = [];
    const overrides = [];
    let cId = 1, sId = 1, oId = 1;
    return {
        courses,
        schedules,
        overrides,
        async createCourse(data) {
            const row = { id: cId++, active: 1, ...data };
            courses.push(row);
            return row;
        },
        async updateCourse(id, updates) {
            const row = courses.find(c => c.id === id);
            if (row) Object.assign(row, updates);
            return row ? { ...row, schedules: schedules.filter(s => s.course_id === row.id) } : null;
        },
        async addScheduleSlot(courseId, slot) {
            const row = { id: sId++, course_id: courseId, ...slot };
            schedules.push(row);
            return row;
        },
        async updateScheduleSlot(scheduleId, updates) {
            const row = schedules.find(s => s.id === scheduleId);
            if (row) Object.assign(row, updates);
            return row || null;
        },
        async listCourses() {
            return courses
                .filter(c => c.active !== 0)
                .map(c => ({ ...c, schedules: schedules.filter(s => s.course_id === c.id) }));
        },
        async findCourseByQuery(q) {
            if (!q) return null;
            const lower = String(q).toLowerCase();
            return (await this.listCourses()).find(c =>
                String(c.id) === lower ||
                c.name.toLowerCase().includes(lower) ||
                (c.alias || '').toLowerCase() === lower
            ) || null;
        },
        async listOverridesByDate(dateStr) {
            return overrides.filter(o => o.override_date === dateStr);
        },
        async createOverride(data) {
            const row = { id: oId++, ...data };
            overrides.push(row);
            return row;
        },
        async deleteOverride(id) {
            const idx = overrides.findIndex(o => o.id === id);
            if (idx !== -1) {
                overrides.splice(idx, 1);
                return true;
            }
            return false;
        },
        async deleteCourse(id) {
            const idx = courses.findIndex(c => c.id === id);
            if (idx !== -1) {
                courses.splice(idx, 1);
            }
            for (let i = schedules.length - 1; i >= 0; i--) {
                if (schedules[i].course_id === id) schedules.splice(i, 1);
            }
            for (let i = overrides.length - 1; i >= 0; i--) {
                if (overrides[i].course_id === id) overrides.splice(i, 1);
            }
            return true;
        }
    };
}

test('CourseService supports 1:N schedules and detects overlapping slots', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);
    const algo = await svc.addCourseWithSchedules({
        name: 'Algoritma & Struktur Data',
        alias: 'algo',
        schedules: [
            { day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.301' },
            { day_of_week: 3, start_time: '13:00', end_time: '15:00', room: 'Lab 2' }
        ]
    });
    assert.equal(algo.schedules.length, 2);

    const conflicts = await svc.detectScheduleConflict({ dayOfWeek: 1, startTime: '09:30', endTime: '11:00' });
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].alias, 'algo');

    // No conflict if back-to-back
    const noConflict = await svc.detectScheduleConflict({ dayOfWeek: 1, startTime: '10:00', endTime: '12:00' });
    assert.equal(noConflict.length, 0);
});

test('CourseService applies cancelled and rescheduled overrides on effective daily schedule', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);
    const basdat = await svc.addCourseWithSchedules({
        name: 'Basis Data',
        alias: 'basdat',
        schedules: [{ day_of_week: 1, start_time: '10:00', end_time: '12:00', room: 'R.202' }]
    });
    await svc.applyConfirmedOverride({
        course_id: basdat.id,
        override_date: '2026-11-16', // Monday
        type: 'rescheduled',
        new_start_time: '14:00',
        new_end_time: '16:00',
        new_room: 'Lab 1'
    });
    const list = await svc.getEffectiveScheduleForDate('2026-11-16');
    assert.equal(list.length, 1);
    assert.equal(list[0].start_time, '14:00');
    assert.equal(list[0].room, 'Lab 1');
});

test('CourseService detects conflict with extra_class and rescheduled overrides on specific date', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    const math = await svc.addCourseWithSchedules({
        name: 'Matematika Diskrit',
        alias: 'matdis',
        schedules: [{ day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.101' }]
    });

    // Add extra class on Monday 2026-11-16 at 15:00-17:00
    await svc.applyConfirmedOverride({
        course_id: math.id,
        override_date: '2026-11-16',
        type: 'extra_class',
        new_start_time: '15:00',
        new_end_time: '17:00',
        new_room: 'R.Audit'
    });

    // Detect conflict on that specific date overlapping the extra class
    const conflictsExtra = await svc.detectScheduleConflict({
        date: '2026-11-16',
        startTime: '16:00',
        endTime: '18:00'
    });
    assert.equal(conflictsExtra.length, 1);
    assert.equal(conflictsExtra[0].alias, 'matdis');

    // Cancel the regular slot on 2026-11-16
    await svc.applyConfirmedOverride({
        course_id: math.id,
        schedule_id: math.schedules[0].id,
        override_date: '2026-11-16',
        type: 'cancelled'
    });

    // Checking regular slot time on that date should now yield NO conflict
    const conflictsCancelled = await svc.detectScheduleConflict({
        date: '2026-11-16',
        startTime: '08:30',
        endTime: '09:30'
    });
    assert.equal(conflictsCancelled.length, 0);
});

test('CourseService requestScheduleOverride checks conflicts and prepares override payload', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    await svc.addCourseWithSchedules({
        name: 'Jaringan Komputer',
        alias: 'jarkom',
        schedules: [{ day_of_week: 2, start_time: '10:00', end_time: '12:00', room: 'Lab Net' }]
    });

    const pending = await svc.requestScheduleOverride({
        courseQuery: 'jarkom',
        overrideDate: '2026-11-17', // Tuesday
        type: 'rescheduled',
        newStartTime: '11:00',
        newEndTime: '13:00',
        newRoom: 'Lab Net 2'
    });

    assert.equal(pending.action, 'schedule_override');
    assert.equal(pending.payload.course_id, 1);
    assert.equal(pending.payload.new_start_time, '11:00');
    assert.equal(pending.conflicts.length, 0);
});

test('CourseService requestScheduleOverride does not infer scheduleId for extra_class and detects overlap with same-course regular slot', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    await svc.addCourseWithSchedules({
        name: 'Struktur Data',
        alias: 'strukdat',
        schedules: [{ day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.101' }]
    });

    const pending = await svc.requestScheduleOverride({
        courseQuery: 'strukdat',
        overrideDate: '2026-11-16', // Monday
        type: 'extra_class',
        newStartTime: '09:00',
        newEndTime: '11:00',
        newRoom: 'Lab 1'
    });

    assert.equal(pending.payload.schedule_id, null);
    assert.equal(pending.conflicts.length, 1);
    assert.equal(pending.conflicts[0].alias, 'strukdat');
});

test('CourseService normalizeTime handles HH:mm:ss strings properly without false back-to-back conflicts', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    await svc.addCourseWithSchedules({
        name: 'Pemrograman Web',
        alias: 'pemweb',
        schedules: [{ day_of_week: 1, start_time: '08:00:00', end_time: '10:00:00', room: 'Lab 3' }]
    });

    // Checking back-to-back class starting at 10:00 (or 10:00:00) should NOT detect conflict
    const conflicts = await svc.detectScheduleConflict({
        dayOfWeek: 1,
        startTime: '10:00',
        endTime: '12:00'
    });
    assert.equal(conflicts.length, 0);

    const conflictsWithSeconds = await svc.detectScheduleConflict({
        dayOfWeek: 1,
        startTime: '10:00:00',
        endTime: '12:00:00'
    });
    assert.equal(conflictsWithSeconds.length, 0);

    // Overlapping check
    const overlapping = await svc.detectScheduleConflict({
        dayOfWeek: 1,
        startTime: '09:30:00',
        endTime: '11:00:00'
    });
    assert.equal(overlapping.length, 1);
    assert.equal(overlapping[0].alias, 'pemweb');
});

test('CourseService applyConfirmedCourseEdit updates course details', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    const os = await svc.addCourseWithSchedules({
        name: 'Sistem Operasi',
        alias: 'sisop',
        sks: 3,
        lecturer: 'Pak Toni'
    });

    const updated = await svc.applyConfirmedCourseEdit({
        course_id: os.id,
        name: 'Sistem Operasi Lanjut',
        lecturer: 'Pak Budi'
    });

    assert.equal(updated.name, 'Sistem Operasi Lanjut');
    assert.equal(updated.lecturer, 'Pak Budi');
    assert.equal(updated.alias, 'sisop');
});

test('CourseService applyConfirmedCourseDelete removes course and its schedules', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    const ai = await svc.addCourseWithSchedules({
        name: 'Kecerdasan Buatan',
        alias: 'ai',
        schedules: [{ day_of_week: 4, start_time: '08:00', end_time: '10:00', room: 'R.302' }]
    });

    const delResult = await svc.applyConfirmedCourseDelete(ai.id);
    assert.equal(delResult.success, true);

    const courses = await repo.listCourses();
    assert.equal(courses.length, 0);
});

test('CourseService addScheduleSlot adds slot and checks conflict', async () => {
    const repo = createInMemoryCourseRepo();
    const svc = new CourseService(repo);

    const algo = await svc.addCourseWithSchedules({
        name: 'Algoritma & Pemrograman',
        alias: 'alpro',
        schedules: [{ day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.101' }]
    });

    const slot = await svc.addScheduleSlot('alpro', {
        day_of_week: 3,
        start_time: '10:00',
        end_time: '12:00',
        room: 'Lab 1'
    });

    assert.equal(slot.course_id, algo.id);
    assert.equal(slot.room, 'Lab 1');
    assert.equal(slot.conflicts.length, 0);

    const updatedCourse = await repo.findCourseByQuery('alpro');
    assert.equal(updatedCourse.schedules.length, 2);
});

test('CourseRepository executes expected SQL queries against dbPool', async () => {
    const queries = [];
    const mockDb = {
        async execute(sql, params) {
            queries.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
            if (sql.includes('INSERT INTO courses')) {
                return [{ insertId: 42, affectedRows: 1 }];
            }
            if (sql.includes('INSERT INTO course_schedules')) {
                return [{ insertId: 99, affectedRows: 1 }];
            }
            if (sql.includes('INSERT INTO schedule_overrides')) {
                return [{ insertId: 101, affectedRows: 1 }];
            }
            if (sql.includes('SELECT * FROM courses WHERE id = ?')) {
                return [[{ id: 42, name: 'Fisika', alias: 'fis', sks: 3, lecturer: 'Pak Joko', active: 1 }]];
            }
            if (sql.includes('SELECT * FROM courses WHERE LOWER(alias) = LOWER(?)')) {
                return [[{ id: 42, name: 'Fisika', alias: 'fis', sks: 3, lecturer: 'Pak Joko', active: 1 }]];
            }
            if (sql.includes('SELECT * FROM courses WHERE active = 1')) {
                return [[{ id: 42, name: 'Fisika', alias: 'fis', sks: 3, lecturer: 'Pak Joko', active: 1 }]];
            }
            if (sql.includes('SELECT * FROM course_schedules WHERE course_id = ?')) {
                return [[{ id: 99, course_id: 42, day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.1' }]];
            }
            if (sql.includes('SELECT * FROM course_schedules ORDER BY')) {
                return [[{ id: 99, course_id: 42, day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.1' }]];
            }
            if (sql.includes('SELECT * FROM schedule_overrides WHERE override_date = ?')) {
                return [[{ id: 101, course_id: 42, override_date: '2026-11-16', type: 'cancelled' }]];
            }
            return [{ affectedRows: 1 }];
        }
    };

    const repo = new CourseRepository(mockDb);
    const course = await repo.createCourse({ name: 'Fisika', alias: 'fis', sks: 3, lecturer: 'Pak Joko' });
    assert.equal(course.id, 42);

    const slot = await repo.addScheduleSlot(42, { day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'R.1' });
    assert.equal(slot.id, 99);

    const found = await repo.findCourseByQuery('fis');
    assert.equal(found.id, 42);
    assert.equal(found.schedules.length, 1);

    const list = await repo.listCourses();
    assert.equal(list.length, 1);
    assert.equal(list[0].schedules.length, 1);

    const override = await repo.createOverride({ course_id: 42, override_date: '2026-11-16', type: 'cancelled' });
    assert.equal(override.id, 101);

    const overrides = await repo.listOverridesByDate('2026-11-16');
    assert.equal(overrides.length, 1);

    const delResult = await repo.deleteCourse(42);
    assert.equal(delResult, true);
});

test('CourseRepository.findCourseByQuery orders active courses before inactive legacy rows', async () => {
    const queries = [];
    const mockDb = {
        async execute(sql, params) {
            queries.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
            if (sql.includes('FROM courses WHERE LOWER(alias)')) {
                return [[{ id: 2, name: 'Algoritma', alias: 'algo', active: 1 }]];
            }
            return [[]];
        }
    };

    const repo = new CourseRepository(mockDb);
    const course = await repo.findCourseByQuery('algo');

    assert.equal(course.id, 2);
    assert.ok(queries[0].sql.includes('ORDER BY active DESC, id ASC LIMIT 1'));
});

