// tests/unit/NikiScheduler.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const NikiScheduler = require('../../src/assistant/scheduler/NikiScheduler');
const ReminderRepository = require('../../src/assistant/repositories/ReminderRepository');
const ReminderService = require('../../src/assistant/services/ReminderService');

function createMockDb(initialRows = []) {
    const rows = initialRows.map(r => ({ ...r }));
    let nextId = rows.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
    const calls = [];

    const db = {
        rows,
        calls,
        async execute(sql, params = []) {
            calls.push({ sql, params });
            const norm = sql.replace(/\s+/g, ' ').trim();

            if (norm.startsWith('INSERT IGNORE INTO reminders') || norm.startsWith('INSERT INTO reminders')) {
                const isIgnore = norm.startsWith('INSERT IGNORE');
                // Determine columns from VALUES (?, ...)
                const match = norm.match(/\(([^)]+)\)\s+VALUES/i);
                const cols = match[1].split(',').map(s => s.trim());
                const colCount = cols.length;
                const rowCount = params.length / colCount;
                let affectedRows = 0;
                let firstInsertId = 0;

                for (let i = 0; i < rowCount; i++) {
                    const obj = {};
                    cols.forEach((c, idx) => {
                        obj[c] = params[i * colCount + idx];
                    });
                    if (obj.marker_key && rows.some(r => r.marker_key === obj.marker_key)) {
                        if (isIgnore) continue;
                        const err = new Error('Duplicate entry');
                        err.code = 'ER_DUP_ENTRY';
                        throw err;
                    }
                    const id = nextId++;
                    if (firstInsertId === 0) firstInsertId = id;
                    rows.push({
                        id,
                        task_id: obj.task_id ?? null,
                        type: obj.type,
                        remind_at: obj.remind_at,
                        expires_at: obj.expires_at ?? null,
                        status: obj.status || 'pending',
                        wa_message_id: obj.wa_message_id ?? null,
                        payload: obj.payload ?? null,
                        marker_key: obj.marker_key ?? null,
                        sent_at: null
                    });
                    affectedRows++;
                }
                return [{ insertId: firstInsertId, affectedRows }];
            }

            if (norm.startsWith('SELECT * FROM reminders WHERE status = \'pending\' AND remind_at <= ?')) {
                const now = new Date(params[0]);
                const matched = rows
                    .filter(r => r.status === 'pending' && new Date(r.remind_at) <= now)
                    .sort((a, b) => new Date(a.remind_at) - new Date(b.remind_at));
                return [matched.map(r => ({ ...r }))];
            }

            if (norm.startsWith('SELECT * FROM reminders WHERE wa_message_id = ?')) {
                const matched = rows.filter(r => r.wa_message_id === params[0]).sort((a, b) => b.id - a.id);
                return [matched.slice(0, 1).map(r => ({ ...r }))];
            }

            if (norm.startsWith('SELECT * FROM reminders WHERE id = ?')) {
                const matched = rows.filter(r => r.id === params[0]);
                return [matched.map(r => ({ ...r }))];
            }

            if (norm.startsWith('SELECT id FROM reminders WHERE marker_key = ?')) {
                const matched = rows.filter(r => r.marker_key === params[0]);
                return [matched.slice(0, 1).map(r => ({ id: r.id }))];
            }

            if (norm.startsWith("UPDATE reminders SET status = 'cancelled' WHERE task_id = ?")) {
                let affected = 0;
                for (const r of rows) {
                    if (r.task_id === params[0] && r.status === 'pending') {
                        r.status = 'cancelled';
                        affected++;
                    }
                }
                return [{ affectedRows: affected }];
            }

            if (norm.startsWith("UPDATE reminders SET status = 'sent'")) {
                const [waMsgId, sentAt, id] = params.length === 3 ? params : [params[0], new Date(), params[1]];
                const r = rows.find(x => x.id === id);
                if (r) {
                    r.status = 'sent';
                    r.wa_message_id = waMsgId;
                    r.sent_at = sentAt;
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 0 }];
            }

            if (norm.startsWith("UPDATE reminders SET status = 'expired'")) {
                const r = rows.find(x => x.id === params[0]);
                if (r) {
                    r.status = 'expired';
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 0 }];
            }

            if (norm.startsWith("UPDATE reminders SET status = 'done'")) {
                const r = rows.find(x => x.id === params[0]);
                if (r) {
                    r.status = 'done';
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 0 }];
            }

            throw new Error(`Unhandled SQL in mock: ${norm}`);
        }
    };

    return db;
}

test('NikiScheduler expires stale attendance/yesterday briefings on catch-up, sends valid task reminders once, and keeps single interval across reconnects', async () => {
    const sent = [], expired = [];
    const reminders = [
        { id: 1, type: 'attendance', remind_at: new Date('2026-11-14T08:00:00+07:00'), expires_at: new Date('2026-11-14T10:00:00+07:00'), status: 'pending', payload: { courseName: 'Algo' } },
        { id: 2, type: 'daily_briefing', remind_at: new Date('2026-11-13T06:30:00+07:00'), expires_at: new Date('2026-11-13T23:59:00+07:00'), status: 'pending', payload: {} },
        { id: 3, type: 'task_deadline', remind_at: new Date('2026-11-14T09:00:00+07:00'), expires_at: new Date('2026-11-15T23:59:00+07:00'), status: 'pending', payload: { title: 'Makalah AI' } }
    ];
    const reminderRepo = {
        async findDuePending(now) { return reminders.filter(r => r.status === 'pending' && r.remind_at <= now); },
        async markExpired(id) { expired.push(id); reminders.find(r => r.id === id).status = 'expired'; },
        async markSent(id, waMsgId) { sent.push({ id, waMsgId }); reminders.find(r => r.id === id).status = 'sent'; },
        async existsDailyMarker() { return true; }
    };
    const fakeSock = {
        async sendMessage(jid, content) { return { key: { id: 'WA-MSG-1' } }; }
    };

    const scheduler = new NikiScheduler({
        ownerJid: '628111@s.whatsapp.net',
        reminderRepo,
        courseService: { async getEffectiveScheduleForDate() { return []; } },
        taskService: { async getUpcomingTasks() { return []; } },
        attendanceService: { formatAttendanceReminderText: (n) => `Absen ${n}` },
        materialVaultService: { async listStaleMaterials() { return []; } }
    });

    scheduler.setSocket(fakeSock);
    scheduler.start();
    const firstInterval = scheduler.intervalId;
    scheduler.setSocket(fakeSock); // simulate reconnect — interval must not duplicate
    scheduler.start();
    assert.equal(scheduler.intervalId, firstInterval);

    await scheduler.runTick(new Date('2026-11-14T13:30:00+07:00'));
    scheduler.stop();
    assert.equal(scheduler.intervalId, null);

    assert.deepEqual(expired, [1, 2]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, 3);
    assert.equal(sent[0].waMsgId, 'WA-MSG-1');
});

test('ReminderRepository serializes/parses JSON payload, uses INSERT IGNORE for markers, cancels by taskId, and never uses LIMIT ?', async () => {
    const db = createMockDb();
    const repo = new ReminderRepository(db);

    const created = await repo.createBulk([
        {
            task_id: 42,
            type: 'task_deadline',
            remind_at: new Date('2026-11-14T10:00:00+07:00'),
            expires_at: new Date('2026-11-15T10:00:00+07:00'),
            status: 'pending',
            payload: { title: 'Laporan Jarkom' }
        },
        {
            task_id: null,
            type: 'daily_briefing',
            remind_at: new Date('2026-11-14T06:30:00+07:00'),
            expires_at: new Date('2026-11-14T23:59:00+07:00'),
            status: 'pending',
            payload: { date: '2026-11-14' },
            marker_key: 'daily_briefing:2026-11-14'
        }
    ]);
    assert.equal(created.length, 2);
    assert.equal(typeof db.rows[0].payload, 'string');

    // Duplicate marker_key ignored safely
    await repo.createBulk([
        {
            task_id: null,
            type: 'daily_briefing',
            remind_at: new Date('2026-11-14T06:30:00+07:00'),
            expires_at: new Date('2026-11-14T23:59:00+07:00'),
            status: 'pending',
            payload: { date: '2026-11-14' },
            marker_key: 'daily_briefing:2026-11-14'
        }
    ]);
    assert.equal(db.rows.length, 2);
    assert.equal(await repo.existsDailyMarker('daily_briefing', '2026-11-14'), true);
    assert.equal(await repo.existsDailyMarker('daily_briefing', '2026-11-15'), false);

    const due = await repo.findDuePending(new Date('2026-11-14T11:00:00+07:00'));
    assert.equal(due.length, 2);
    assert.deepEqual(due[1].payload, { title: 'Laporan Jarkom' });

    await repo.markSent(due[1].id, 'WA-XYZ');
    const foundByWa = await repo.findByWaMessageId('WA-XYZ');
    assert.equal(foundByWa.id, due[1].id);
    assert.deepEqual(foundByWa.payload, { title: 'Laporan Jarkom' });

    // Cancel pending reminders for task 42
    await repo.createBulk([
        {
            task_id: 42,
            type: 'task_deadline',
            remind_at: new Date('2026-11-15T07:00:00+07:00'),
            expires_at: new Date('2026-11-15T10:00:00+07:00'),
            status: 'pending',
            payload: { title: 'Laporan Jarkom' }
        }
    ]);
    const cancelledCount = await repo.cancelByTaskId(42);
    assert.equal(cancelledCount, 1);

    // Ensure no SQL uses LIMIT ?
    for (const call of db.calls) {
        assert.equal(/LIMIT\s*\?/i.test(call.sql), false, `Forbidden LIMIT ? in SQL: ${call.sql}`);
    }
});

test('ReminderService handles findByWaMessageId JSON parsing, markReminderDone, and createSnooze with both scheduledAt and remindAt', async () => {
    const db = createMockDb([
        {
            id: 10,
            task_id: 7,
            type: 'task_deadline',
            remind_at: new Date('2026-11-14T09:00:00+07:00'),
            expires_at: new Date('2026-11-15T09:00:00+07:00'),
            status: 'sent',
            wa_message_id: 'STANZA-99',
            payload: JSON.stringify({ title: 'Tugas PBO' })
        }
    ]);
    const repo = new ReminderRepository(db);
    const service = new ReminderService(repo);

    const found = await service.findByWaMessageId('STANZA-99');
    assert.equal(found.id, 10);
    assert.deepEqual(found.payload, { title: 'Tugas PBO' });

    // Snooze using scheduledAt (NikiOrchestrator contract) + reminderId fallback
    const snooze1 = await service.createSnooze({
        reminderId: 10,
        scheduledAt: new Date('2026-11-14T14:00:00+07:00'),
        messagePreview: 'Nanti sore ya'
    });
    assert.equal(snooze1.task_id, 7);
    assert.equal(snooze1.type, 'snooze');
    assert.equal(new Date(snooze1.remind_at).toISOString(), new Date('2026-11-14T14:00:00+07:00').toISOString());

    // Snooze using remindAt (Task brief contract)
    const snooze2 = await service.createSnooze({
        taskId: 8,
        remindAt: '2026-11-14 15:30',
        messagePreview: 'Review materi'
    });
    assert.equal(snooze2.task_id, 8);
    assert.equal(new Date(snooze2.remind_at).toISOString(), new Date('2026-11-14T15:30:00+07:00').toISOString());

    await service.markReminderDone(10);
    assert.equal(db.rows[0].status, 'done');
});

test('NikiScheduler seeds daily_briefing, attendance, and Sunday weekly_recap with listStaleMaterials(60)', async () => {
    const db = createMockDb();
    const repo = new ReminderRepository(db);
    const sentMessages = [];
    let staleCalledWith = null;

    const scheduler = new NikiScheduler({
        ownerJid: '628111@s.whatsapp.net',
        reminderRepo: repo,
        courseService: {
            async getEffectiveScheduleForDate(dateStr) {
                if (dateStr === '2026-11-15') {
                    return [
                        { course_id: 3, course_name: 'Basis Data', start_time: '08:00', end_time: '10:00', room: 'R.301' }
                    ];
                }
                return [];
            }
        },
        taskService: {
            async getUpcomingTasks() {
                return [{ id: 1, title: 'Project Akhir', deadline_at: '2026-11-18T23:59:00+07:00', progress_pct: 40 }];
            }
        },
        attendanceService: {
            formatAttendanceReminderText(name, start, room) {
                return `Presensi ${name} (${start}) @ ${room}`;
            }
        },
        materialVaultService: {
            async listStaleMaterials(days) {
                staleCalledWith = days;
                return [{ id: 5, title: 'Slide Pertemuan 1.pdf', original_filename: 'Slide Pertemuan 1.pdf' }];
            }
        }
    });

    scheduler.setSocket({
        async sendMessage(jid, content) {
            sentMessages.push({ jid, text: content.text });
            return { key: { id: `MSG-${sentMessages.length}` } };
        }
    });

    // 2026-11-15 is Sunday in WIB; 19:35 WIB is after 06:30, 08:00-10:00 (expired!), and 19:30 (weekly_recap due!)
    await scheduler.runTick(new Date('2026-11-15T19:35:00+07:00'));

    // Verify seeded rows: daily_briefing, attendance, weekly_recap
    const types = db.rows.map(r => r.type).sort();
    assert.deepEqual(types, ['attendance', 'daily_briefing', 'weekly_recap']);
    assert.equal(db.rows.find(r => r.type === 'attendance').status, 'expired');
    assert.equal(db.rows.find(r => r.type === 'daily_briefing').status, 'sent');
    assert.equal(db.rows.find(r => r.type === 'weekly_recap').status, 'sent');
    assert.equal(staleCalledWith, 60);
    assert.ok(sentMessages.some(m => m.text.includes('Slide Pertemuan 1.pdf')));

    // Second tick on same day does not duplicate markers or re-send
    const countBefore = sentMessages.length;
    await scheduler.runTick(new Date('2026-11-15T19:40:00+07:00'));
    assert.equal(db.rows.length, 3);
    assert.equal(sentMessages.length, countBefore);
});

test('NikiScheduler guards null socket, sendMessage errors, and overlapping ticks', async () => {
    const db = createMockDb([
        {
            id: 99,
            type: 'daily_briefing',
            remind_at: new Date('2026-11-14T06:30:00+07:00'),
            expires_at: new Date('2026-11-14T23:59:00+07:00'),
            status: 'sent',
            marker_key: 'daily_briefing:2026-11-14',
            payload: JSON.stringify({ date: '2026-11-14' })
        },
        {
            id: 1,
            type: 'task_deadline',
            remind_at: new Date('2026-11-14T10:00:00+07:00'),
            expires_at: new Date('2026-11-15T10:00:00+07:00'),
            status: 'pending',
            payload: JSON.stringify({ title: 'Tugas A' })
        },
        {
            id: 2,
            type: 'task_deadline',
            remind_at: new Date('2026-11-14T10:05:00+07:00'),
            expires_at: new Date('2026-11-15T10:00:00+07:00'),
            status: 'pending',
            payload: JSON.stringify({ title: 'Tugas B' })
        }
    ]);
    const repo = new ReminderRepository(db);
    const scheduler = new NikiScheduler({
        ownerJid: '628111@s.whatsapp.net',
        reminderRepo: repo,
        courseService: { async getEffectiveScheduleForDate() { return []; } },
        taskService: { async getUpcomingTasks() { return []; } },
        materialVaultService: { async listStaleMaterials() { return []; } }
    });

    // 1. Null socket: must NOT mark reminders sent
    await scheduler.runTick(new Date('2026-11-14T11:00:00+07:00'));
    assert.equal(db.rows.find(r => r.id === 1).status, 'pending');
    assert.equal(db.rows.find(r => r.id === 2).status, 'pending');

    // 2. Overlapping tick guard
    scheduler.isTickRunning = true;
    scheduler.setSocket({
        async sendMessage() {
            throw new Error('Should not be called while tick is running');
        }
    });
    await scheduler.runTick(new Date('2026-11-14T11:00:00+07:00'));
    scheduler.isTickRunning = false;

    // 3. sendMessage error on first reminder should not mark it sent and should continue to second
    let callNum = 0;
    scheduler.setSocket({
        async sendMessage() {
            callNum++;
            if (callNum === 1) throw new Error('WA network blip');
            return { key: { id: 'WA-RECOVERED' } };
        }
    });

    await scheduler.runTick(new Date('2026-11-14T11:00:00+07:00'));
    // First valid reminder failed -> stays pending; second succeeded -> sent
    const pendingTaskReminders = db.rows.filter(r => r.type === 'task_deadline' && r.status === 'pending');
    const sentTaskReminders = db.rows.filter(r => r.type === 'task_deadline' && r.status === 'sent');
    assert.equal(pendingTaskReminders.length, 1);
    assert.equal(sentTaskReminders.length, 1);
    assert.equal(sentTaskReminders[0].wa_message_id, 'WA-RECOVERED');

    // 4. Socket without sendMessage function: must NOT mark remaining pending reminder sent
    scheduler.setSocket({});
    await scheduler.runTick(new Date('2026-11-14T11:05:00+07:00'));
    assert.equal(db.rows.filter(r => r.type === 'task_deadline' && r.status === 'pending').length, 1);
});

test('NikiScheduler resets isTickRunning when findDuePending throws and formats naive WIB datetimes consistently under TZ=UTC', async () => {
    let shouldThrow = true;
    const sentTexts = [];
    const reminderRepo = {
        async existsDailyMarker() { return true; },
        async findDuePending(now) {
            if (shouldThrow) {
                throw new Error('DB transient error');
            }
            return [
                {
                    id: 50,
                    type: 'task_deadline',
                    remind_at: '2026-11-15 08:00',
                    expires_at: '2026-11-15 23:59',
                    status: 'pending',
                    payload: { title: 'UTS Sistem Operasi', deadline_at: '2026-11-15 23:59' }
                }
            ];
        },
        async markSent(id, waMsgId) {
            sentTexts.push({ id, waMsgId });
        }
    };

    const captured = [];
    const scheduler = new NikiScheduler({
        ownerJid: '628111@s.whatsapp.net',
        reminderRepo
    });
    scheduler.setSocket({
        async sendMessage(jid, content) {
            captured.push(content.text);
            return { key: { id: 'WA-NAIVE-WIB' } };
        }
    });

    await assert.rejects(() => scheduler.runTick('2026-11-15 10:00'), /DB transient error/);
    assert.equal(scheduler.isTickRunning, false);

    shouldThrow = false;
    await scheduler.runTick('2026-11-15 10:00');
    assert.equal(scheduler.isTickRunning, false);
    assert.equal(sentTexts.length, 1);
    assert.equal(sentTexts[0].id, 50);
    assert.ok(captured[0].includes('2026-11-15'));
    assert.ok(captured[0].includes('23:59'));
});

test('ReminderService creates personal reminder 1 hour before event_at (15:00 -> 14:00 WIB) and NikiScheduler dispatches it', async () => {
    const fixedNow = new Date('2026-11-16T11:30:00+07:00');
    const baseTimeUtil = require('../../src/assistant/utils/time');
    const timeUtil = {
        ...baseTimeUtil,
        getNowWib: () => new Date(fixedNow)
    };

    const db = createMockDb();
    const repo = new ReminderRepository(db);
    repo.listUpcomingPending = async (now = fixedNow) => {
        const nowMs = new Date(now).getTime();
        return db.rows
            .filter(r => r.status === 'pending' && (!r.expires_at || new Date(r.expires_at).getTime() >= nowMs))
            .map(r => ({ ...r, payload: JSON.parse(r.payload) }));
    };
    repo.cancelById = async (id) => {
        const row = db.rows.find(r => r.id === id && r.status === 'pending');
        if (!row) return false;
        row.status = 'cancelled';
        return true;
    };

    const service = new ReminderService(repo, timeUtil);
    const created = await service.createPersonalReminder({
        title: 'Pergi ke coffee shop (ada kerjaan)',
        eventAt: '2026-11-16 15:00'
    });

    assert.equal(created.remind_at_wib, '2026-11-16 14:00 WIB');
    assert.equal(created.event_at_wib, '2026-11-16 15:00 WIB');
    assert.equal(created.adjusted, false);

    const listed = await service.listUpcomingPending(fixedNow, 10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].title, 'Pergi ke coffee shop (ada kerjaan)');
    assert.equal(listed[0].remind_at_wib, '2026-11-16 14:00 WIB');

    const sentMessages = [];
    const scheduler = new NikiScheduler({
        ownerJid: '628111@s.whatsapp.net',
        reminderRepo: repo,
        timeUtil
    });
    scheduler.setSocket({
        async sendMessage(jid, content) {
            sentMessages.push(content.text);
            return { key: { id: 'MSG-CUSTOM-1' } };
        }
    });

    // Pre-mark daily_briefing for 2026-11-16 so only custom reminder is under test
    db.rows.push({
        id: 999,
        type: 'daily_briefing',
        remind_at: new Date('2026-11-16T06:30:00+07:00'),
        expires_at: new Date('2026-11-16T23:59:00+07:00'),
        status: 'sent',
        marker_key: 'daily_briefing:2026-11-16',
        payload: JSON.stringify({ date: '2026-11-16' })
    });

    // At 13:55 WIB: not due yet
    await scheduler.runTick(new Date('2026-11-16T13:55:00+07:00'));
    assert.equal(sentMessages.length, 0);

    // At 14:00 WIB: fires!
    await scheduler.runTick(new Date('2026-11-16T14:00:00+07:00'));
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0], /Pergi ke coffee shop/);
    assert.match(sentMessages[0], /15:00 WIB/);
    assert.doesNotMatch(sentMessages[0], /\*/);

    // Test smart lead-time clamp when event is < 60m away
    const nearNow = new Date('2026-11-16T14:30:00+07:00');
    const nearService = new ReminderService(repo, { ...baseTimeUtil, getNowWib: () => new Date(nearNow) });
    const nearCreated = await nearService.createPersonalReminder({
        title: 'Ketemu dosen',
        eventAt: '2026-11-16 15:00'
    });
    assert.equal(nearCreated.remind_at_wib, '2026-11-16 14:45 WIB');
    assert.equal(nearCreated.adjusted, true);

    assert.equal(await service.cancelReminder(nearCreated.id), true);
});

test('WeatherService and NikiScheduler send soft-spoken pagi, siang, sore weather updates for Karawang and fall back cleanly', async () => {
    const WeatherService = require('../../src/assistant/services/WeatherService');
    const baseTimeUtil = require('../../src/assistant/utils/time');

    const samplePayload = {
        current: {
            time: '2026-11-17T07:00',
            temperature_2m: 31.6,
            apparent_temperature: 35.1,
            relative_humidity_2m: 72,
            precipitation: 0,
            weather_code: 0,
            is_day: 1
        },
        hourly: {
            time: Array.from({ length: 24 }, (_, h) => `2026-11-17T${String(h).padStart(2, '0')}:00`),
            temperature_2m: Array.from({ length: 24 }, (_, h) => (h >= 11 && h <= 14 ? 33 : 29)),
            precipitation_probability: Array.from({ length: 24 }, () => 10),
            weather_code: Array.from({ length: 24 }, () => 1),
            uv_index: Array.from({ length: 24 }, (_, h) => (h === 12 ? 8.9 : (h === 7 ? 2.1 : 4.5)))
        },
        daily: {
            weather_code: [1],
            temperature_2m_max: [34.2],
            temperature_2m_min: [25.1],
            uv_index_max: [8.9],
            precipitation_probability_max: [15]
        }
    };

    const fakeFetch = async () => ({
        ok: true,
        async json() {
            return samplePayload;
        }
    });

    let geminiFail = false;
    const fakeGemini = {
        async generateTurn({ systemInstruction, contents }) {
            assert.match(systemInstruction, /soft-spoken/i);
            assert.match(contents[0].parts[0].text, /Karawang/);
            if (geminiFail) throw new Error('429');
            return {
                text: '**Pagii**, cuaca di Karawang pagi ini cerah 32 derajat yaa. Jangan lupa pakai sunscreen soalnya UV nanti tinggi (8.9), dan prediksi hari ini gak bakal hujan kok.',
                functionCalls: []
            };
        }
    };

    const weatherService = new WeatherService({
        geminiClient: fakeGemini,
        fetchImpl: fakeFetch,
        timeUtil: baseTimeUtil
    });

    const db = createMockDb([
        {
            id: 900,
            type: 'daily_briefing',
            remind_at: new Date('2026-11-17T06:30:00+07:00'),
            expires_at: new Date('2026-11-17T23:59:00+07:00'),
            status: 'sent',
            marker_key: 'daily_briefing:2026-11-17',
            payload: JSON.stringify({ date: '2026-11-17' })
        }
    ]);
    const repo = new ReminderRepository(db);
    const sent = [];

    const scheduler = new NikiScheduler({
        ownerJid: '628111@s.whatsapp.net',
        reminderRepo: repo,
        weatherService,
        timeUtil: baseTimeUtil
    });
    scheduler.setSocket({
        async sendMessage(_jid, content) {
            sent.push(content.text);
            return { key: { id: `W-${sent.length}` } };
        }
    });

    // At 07:05 WIB: seeds all 3 weather slots and sends pagi (stripping accidental **)
    await scheduler.runTick(new Date('2026-11-17T07:05:00+07:00'));
    assert.deepEqual(
        db.rows.filter(r => r.type.startsWith('weather_')).map(r => r.type),
        ['weather_pagi', 'weather_siang', 'weather_sore']
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Karawang/);
    assert.doesNotMatch(sent[0], /\*/);

    // At 12:05 WIB with Gemini failing: uses soft-spoken fallback, still sends siang update without markdown
    geminiFail = true;
    await scheduler.runTick(new Date('2026-11-17T12:05:00+07:00'));
    assert.equal(sent.length, 2);
    assert.match(sent[1], /Karawang/);
    assert.match(sent[1], /sunscreen|UV/i);
    assert.doesNotMatch(sent[1], /\*/);

    // Verify rain prediction case when hourly rain probability is high in afternoon
    samplePayload.hourly.precipitation_probability[16] = 85;
    samplePayload.hourly.precipitation_probability[17] = 90;
    samplePayload.hourly.weather_code[16] = 61;
    await scheduler.runTick(new Date('2026-11-17T16:05:00+07:00'));
    assert.equal(sent.length, 3);
    assert.match(sent[2], /potensi hujan.*16:00-17:00 WIB/i);
});
