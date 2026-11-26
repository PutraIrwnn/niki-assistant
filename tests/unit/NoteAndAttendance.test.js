// tests/unit/NoteAndAttendance.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const NoteService = require('../../src/assistant/services/NoteService');
const AttendanceService = require('../../src/assistant/services/AttendanceService');
const NoteRepository = require('../../src/assistant/repositories/NoteRepository');
const AttendanceRepository = require('../../src/assistant/repositories/AttendanceRepository');
const { formatDateWib } = require('../../src/assistant/utils/time');

test('NoteService: constructor validates noteRepo', () => {
    assert.throws(() => new NoteService(null), /noteRepo is required/);
});

test('NoteService: saves and searches quick notes by keyword and tags', async () => {
    const notes = [];
    let id = 1;
    const repo = {
        async createNote(d) {
            const r = { id: id++, ...d, created_at: new Date() };
            notes.push(r);
            return r;
        },
        async searchNotes(q) {
            const lower = q.toLowerCase();
            return notes.filter(n =>
                (n.content && n.content.toLowerCase().includes(lower)) ||
                (n.tags && n.tags.toLowerCase().includes(lower))
            );
        },
        async listRecent(limit = 20) {
            return notes.slice(0, limit);
        }
    };
    const svc = new NoteService(repo);

    // Validation check
    await assert.rejects(
        () => svc.addNote({ content: '   ' }),
        /Content is required/
    );

    const note1 = await svc.addNote({
        content: 'UTS Basdat open book catatan tulisan tangan',
        tags: 'uts,basdat',
        courseId: 2
    });
    assert.equal(note1.id, 1);
    assert.equal(note1.course_id, 2);

    // Array tags support
    const note2 = await svc.addNote({
        content: 'Tugas kelompok modul 4',
        tags: ['kelompok', 'modul4'],
        courseId: 3
    });
    assert.equal(note2.id, 2);
    assert.equal(note2.tags, 'kelompok,modul4');

    const foundByContent = await svc.searchNotes('open book');
    assert.equal(foundByContent.length, 1);
    assert.equal(foundByContent[0].id, 1);

    const foundByTag = await svc.searchNotes('basdat');
    assert.equal(foundByTag.length, 1);

    const foundByArrayTag = await svc.searchNotes('modul4');
    assert.equal(foundByArrayTag.length, 1);

    const notFound = await svc.searchNotes('kalkulus');
    assert.equal(notFound.length, 0);

    const emptyQuery = await svc.searchNotes('');
    assert.equal(emptyQuery.length, 0);
});

test('NoteService: listRecentNotes returns notes capped by limit', async () => {
    const notes = [
        { id: 1, content: 'Catatan 1' },
        { id: 2, content: 'Catatan 2' },
        { id: 3, content: 'Catatan 3' }
    ];
    const repo = {
        async listRecent(limit) {
            return notes.slice(0, limit);
        }
    };
    const svc = new NoteService(repo);
    const recent = await svc.listRecentNotes(2);
    assert.equal(recent.length, 2);
    assert.equal(recent[0].id, 1);
});

test('NoteService: applyConfirmedNoteEdit validates and applies updates', async () => {
    let updatedPayload = null;
    const repo = {
        async updateNote(id, data) {
            updatedPayload = { id, ...data };
            return updatedPayload;
        }
    };
    const svc = new NoteService(repo);

    await assert.rejects(
        () => svc.applyConfirmedNoteEdit({}),
        /Note ID is required/
    );

    await assert.rejects(
        () => svc.applyConfirmedNoteEdit({ noteId: 5, content: '   ' }),
        /Content cannot be empty/
    );

    const res = await svc.applyConfirmedNoteEdit({
        noteId: 5,
        content: 'Materi revisi bab 3',
        tags: 'revisi,bab3',
        courseId: 1
    });

    assert.equal(res.id, 5);
    assert.equal(res.content, 'Materi revisi bab 3');
    assert.equal(res.course_id, 1);
    assert.equal(res.tags, 'revisi,bab3');

    // Array tags in edit
    const resArrayTags = await svc.applyConfirmedNoteEdit({
        noteId: 5,
        tags: ['revisi', 'bab3', 'final']
    });
    assert.equal(resArrayTags.tags, 'revisi,bab3,final');
});

test('NoteService: applyConfirmedNoteDelete validates and deletes note', async () => {
    let deletedId = null;
    const repo = {
        async deleteNote(id) {
            deletedId = id;
            return true;
        }
    };
    const svc = new NoteService(repo);

    await assert.rejects(
        () => svc.applyConfirmedNoteDelete(null),
        /Note ID is required/
    );

    const res1 = await svc.applyConfirmedNoteDelete(12);
    assert.equal(res1, true);
    assert.equal(deletedId, 12);

    const res2 = await svc.applyConfirmedNoteDelete({ noteId: 15 });
    assert.equal(res2, true);
    assert.equal(deletedId, 15);
});

test('NoteRepository: operates against MySQL pool without LIMIT ? placeholders', async () => {
    const executed = [];
    const mockDb = {
        async execute(sql, params) {
            if (/LIMIT\s+\?/i.test(sql)) {
                throw new Error('MySQL prepared statement error 1210: LIMIT ? placeholder rejected');
            }
            executed.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
            if (sql.includes('INSERT INTO notes')) {
                return [{ insertId: 77 }];
            }
            if (sql.includes('SELECT') && sql.includes('WHERE id = ?')) {
                return [[{ id: params[0], content: 'Test note', course_id: 1, tags: 'demo' }]];
            }
            if (sql.includes('SELECT') && (sql.includes('LIKE') || sql.includes('ORDER BY'))) {
                return [[{ id: 77, content: 'Test note', course_id: 1, tags: 'demo' }]];
            }
            if (sql.includes('UPDATE notes')) {
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('DELETE FROM notes')) {
                return [{ affectedRows: 1 }];
            }
            return [[]];
        }
    };

    const repo = new NoteRepository(mockDb);

    const created = await repo.createNote({
        courseId: 1,
        content: 'Test note',
        tags: 'demo'
    });
    assert.equal(created.id, 77);
    assert.equal(created.course_id, 1);
    assert.equal(created.content, 'Test note');

    const found = await repo.findNoteById(77);
    assert.equal(found.id, 77);

    const searchResults = await repo.searchNotes('test');
    assert.equal(searchResults.length, 1);
    assert.equal(executed.some(e => e.sql.includes('LIKE ?') && e.params[0] === '%test%'), true);

    // Standard limit
    const recent = await repo.listRecent(5);
    assert.equal(recent.length, 1);
    const recentQuery = executed.find(e => e.sql.includes('ORDER BY id DESC LIMIT 5'));
    assert.ok(recentQuery, 'Expected inlined LIMIT 5 query');

    // Sanitized limit for negative / NaN
    await repo.listRecent(-10);
    const recentFallbackQuery = executed.find(e => e.sql.includes('ORDER BY id DESC LIMIT 20'));
    assert.ok(recentFallbackQuery, 'Expected fallback LIMIT 20 on negative limit');

    await repo.listRecent('invalid');
    assert.ok(executed.filter(e => e.sql.includes('LIMIT 20')).length >= 2);

    const updated = await repo.updateNote(77, { content: 'Updated note' });
    assert.equal(updated.id, 77);

    const deleted = await repo.deleteNote(77);
    assert.equal(deleted, true);
});

test('AttendanceService: constructor validates attendanceRepo and configures portalUrl', () => {
    assert.throws(() => new AttendanceService(null), /attendanceRepo is required/);

    const repo = {};
    const defaultSvc = new AttendanceService(repo);
    assert.match(defaultSvc.portalUrl, /https:\/\/sipt2\.ubpkarawang\.ac\.id\/apps/);

    const customSvc = new AttendanceService(repo, 'https://custom-portal.edu');
    assert.equal(customSvc.portalUrl, 'https://custom-portal.edu');
});

test('AttendanceService: formats reminder text with UBP Karawang portal link and logs status', async () => {
    const logs = [];
    const repo = {
        async upsertLog(d) {
            logs.push(d);
            return { id: 1, ...d };
        },
        async listByDateRange() {
            return logs;
        }
    };
    const svc = new AttendanceService(repo, 'https://sipt2.ubpkarawang.ac.id/apps');
    const msg = svc.formatAttendanceReminderText('Basis Data', '10:00', 'R.202');
    assert.match(msg, /Basis Data/);
    assert.match(msg, /https:\/\/sipt2\.ubpkarawang\.ac\.id\/apps/);

    // Default date to today WIB if omitted
    const todayWib = formatDateWib();
    const logged = await svc.logAttendance({ courseId: 2, status: 'hadir', note: 'Tepat waktu' });
    assert.equal(logged.status, 'hadir');
    assert.equal(logged.course_id, 2);
    assert.equal(logged.log_date, todayWib);
    assert.equal(logged.note, 'Tepat waktu');

    // Reject invalid status
    await assert.rejects(
        () => svc.logAttendance({ courseId: 2, status: 'bolos' }),
        /Invalid status/
    );

    // List by date range
    const rangeLogs = await svc.listAttendanceByDateRange('2026-11-01', '2026-11-30', 2);
    assert.equal(rangeLogs.length, 1);

    await assert.rejects(
        () => svc.listAttendanceByDateRange(null, '2026-11-30'),
        /startDate and endDate are required/
    );
});

test('AttendanceRepository: upserts log using select-then-insert/update, preserves note on undefined, and sanitizes listByCourse', async () => {
    const executed = [];
    let existingRow = null;

    const mockDb = {
        async execute(sql, params) {
            if (/LIMIT\s+\?/i.test(sql)) {
                throw new Error('MySQL prepared statement error 1210: LIMIT ? placeholder rejected');
            }
            executed.push({ sql: sql.trim().replace(/\s+/g, ' '), params });
            if (sql.includes('SELECT') && sql.includes('FROM attendance_logs WHERE course_id <=> ? AND log_date = ?')) {
                return [existingRow ? [existingRow] : []];
            }
            if (sql.includes('INSERT INTO attendance_logs')) {
                return [{ insertId: 99 }];
            }
            if (sql.includes('UPDATE attendance_logs')) {
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('SELECT') && sql.includes('log_date >= ? AND a.log_date <= ?')) {
                return [[{ id: 99, course_id: params[2] || null, log_date: params[0], status: 'hadir' }]];
            }
            if (sql.includes('SELECT * FROM attendance_logs WHERE course_id = ?')) {
                return [[{ id: 99, course_id: params[0], log_date: '2026-11-14', status: 'hadir' }]];
            }
            return [[]];
        }
    };

    const repo = new AttendanceRepository(mockDb);

    // 1. Insert when not exists (with null course_id)
    const insertedNullCourse = await repo.upsertLog({
        courseId: null,
        date: '2026-11-14',
        status: 'hadir',
        note: 'General check-in'
    });
    assert.equal(insertedNullCourse.id, 99);
    assert.equal(insertedNullCourse.course_id, null);
    assert.equal(insertedNullCourse.status, 'hadir');

    // 2. Update when exists with explicit new note
    existingRow = { id: 99, course_id: null, log_date: '2026-11-14', status: 'hadir', note: 'General check-in' };
    const updatedLog = await repo.upsertLog({
        courseId: null,
        date: '2026-11-14',
        status: 'izin',
        note: 'Sakit flu mendadak'
    });
    assert.equal(updatedLog.id, 99);
    assert.equal(updatedLog.status, 'izin');
    assert.equal(updatedLog.note, 'Sakit flu mendadak');

    // 3. Update when exists and data.note === undefined -> preserve existing note
    existingRow = { id: 100, course_id: 1, log_date: '2026-11-15', status: 'hadir', note: 'Catatan penting' };
    const preservedNoteLog = await repo.upsertLog({
        courseId: 1,
        date: '2026-11-15',
        status: 'sakit'
        // note is omitted
    });
    assert.equal(preservedNoteLog.id, 100);
    assert.equal(preservedNoteLog.status, 'sakit');
    assert.equal(preservedNoteLog.note, 'Catatan penting');

    // 4. Query date range
    const logs = await repo.listByDateRange('2026-11-01', '2026-11-30', 2);
    assert.equal(logs.length, 1);

    // 5. listByCourse with custom limit
    const courseLogs1 = await repo.listByCourse(5, 10);
    assert.equal(courseLogs1.length, 1);
    const courseQuery1 = executed.find(e => e.sql.includes('WHERE course_id = ? ORDER BY log_date DESC LIMIT 10'));
    assert.ok(courseQuery1, 'Expected inlined LIMIT 10 query without LIMIT ? placeholder');
    assert.deepEqual(courseQuery1.params, [5]);

    // 6. listByCourse with negative limit -> fallback to 50
    executed.length = 0;
    await repo.listByCourse(5, -10);
    const courseQueryNegative = executed.find(e => e.sql.includes('LIMIT 50'));
    assert.ok(courseQueryNegative, 'Expected fallback LIMIT 50 on negative limit');
    assert.deepEqual(courseQueryNegative.params, [5]);

    // 7. listByCourse with NaN / invalid limit -> fallback to 50
    executed.length = 0;
    await repo.listByCourse(5, 'invalid_limit');
    const courseQueryNaN = executed.find(e => e.sql.includes('LIMIT 50'));
    assert.ok(courseQueryNaN, 'Expected fallback LIMIT 50 on invalid limit string');
    assert.deepEqual(courseQueryNaN.params, [5]);
});
