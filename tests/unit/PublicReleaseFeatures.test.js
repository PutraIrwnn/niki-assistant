const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const CourseService = require('../../src/assistant/services/CourseService');
const FocusTimerService = require('../../src/assistant/services/FocusTimerService');
const WeeklyRecapImageService = require('../../src/assistant/services/WeeklyRecapImageService');
const GoogleCalendarService = require('../../src/assistant/services/GoogleCalendarService');
const GeminiClient = require('../../src/assistant/ai/GeminiClient');
const { audioBufferToOpusPtt } = require('../../src/assistant/utils/ttsAudio');
const NikiOrchestrator = require('../../src/assistant/NikiOrchestrator');
const { createNikiAssistant } = require('../../src/assistant/NikiBootstrap');
const statusCommand = require('../../src/commands/status');
const rekapCommand = require('../../src/commands/rekap');
const messageHandler = require('../../src/handlers/messageHandler');

function createSilentWavBuffer() {
    return execFileSync('ffmpeg', [
        '-y',
        '-f', 'lavfi',
        '-i', 'sine=frequency=440:duration=0.25',
        '-ar', '16000',
        '-ac', '1',
        '-f', 'wav',
        'pipe:1'
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
}

test('CourseService.batchImportCourses imports multiple courses, skips duplicates, and reports conflicts', async () => {
    const existingCourses = [
        { id: 1, name: 'Basis Data', alias: 'BD', schedules: [{ day_of_week: 1, start_time: '08:00', end_time: '10:00', room: 'A1' }] }
    ];
    let nextId = 2;
    const courseRepo = {
        async listCourses() { return existingCourses; },
        async listAllSchedules() {
            return existingCourses.flatMap(c => (c.schedules || []).map(s => ({
                ...s,
                course_id: c.id,
                course_name: c.name
            })));
        },
        async createCourse(data) {
            const c = { id: nextId++, ...data, schedules: [] };
            existingCourses.push(c);
            return c;
        },
        async addScheduleSlot(courseId, slot) {
            const target = existingCourses.find(c => c.id === courseId);
            const full = { id: nextId++, course_id: courseId, ...slot };
            if (target) target.schedules.push(full);
            return full;
        }
    };

    const service = new CourseService(courseRepo);
    const res = await service.batchImportCourses([
        {
            name: 'Basis Data',
            alias: 'BD',
            schedules: [{ day_of_week: 1, start_time: '08:00', end_time: '10:00' }]
        },
        {
            name: 'Kecerdasan Buatan',
            alias: 'KB',
            sks: 3,
            schedules: [{ day_of_week: 1, start_time: '09:00', end_time: '11:00', room: 'B2' }]
        },
        {
            name: 'Jaringan Komputer',
            alias: 'Jarkom',
            schedules: [{ day_of_week: 3, start_time: '13:00', end_time: '15:00', room: 'Lab 2' }]
        }
    ]);

    assert.equal(res.ok, true);
    assert.equal(res.importedCount, 2);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.conflicts.length, 1);
    assert.equal(res.conflicts[0].forCourse, 'Kecerdasan Buatan');
});

test('FocusTimerService manages focus/break/stop/status and notifies socket on completion', async () => {
    const callbacks = [];
    const sent = [];
    let currentNow = 1_700_000_000_000;

    const timerService = new FocusTimerService({
        ownerJid: '628111@s.whatsapp.net',
        nowFn: () => currentNow,
        setTimeoutFn: (fn, ms) => {
            const handle = { fn, ms, unref() {} };
            callbacks.push(handle);
            return handle;
        },
        clearTimeoutFn: () => {}
    });

    timerService.setBotSocket({
        async sendMessage(jid, msg) {
            sent.push({ jid, msg });
        }
    });

    const startRes = timerService.startFocus({
        chatJid: '628111@s.whatsapp.net',
        minutes: 25,
        label: 'Skripsi Bab 3',
        breakMinutes: 5
    });
    assert.equal(startRes.ok, true);
    assert.equal(startRes.minutes, 25);

    currentNow += 10 * 60 * 1000;
    const statusRes = timerService.getStatus('628111@s.whatsapp.net');
    assert.equal(statusRes.active, true);
    assert.equal(statusRes.remainingMinutes, 15);

    // Fire timer callback synchronously
    await callbacks[0].fn();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg.text, /Skripsi Bab 3/);

    const stopBefore = timerService.stopFocus('628111@s.whatsapp.net');
    assert.equal(stopBefore.stopped, false);
});

test('GeminiClient.synthesizeSpeech and audioBufferToOpusPtt produce OGG/Opus PTT buffer', async () => {
    const wavBuf = createSilentWavBuffer();
    let capturedUrl = '';

    const client = new GeminiClient({
        apiKey: 'test-key',
        fetchImpl: async (url) => {
            capturedUrl = url;
            return {
                ok: true,
                async json() {
                    return {
                        outputs: [
                            { type: 'audio', data: wavBuf.toString('base64'), mime_type: 'audio/wav' }
                        ]
                    };
                }
            };
        }
    });

    const tts = await client.synthesizeSpeech('Halo Putra, tugas basis data kamu aman!', { voiceName: 'Kore' });
    assert.match(capturedUrl, /v1beta\/interactions/);
    assert.equal(Buffer.isBuffer(tts.audioBuffer), true);

    const opusBuf = await audioBufferToOpusPtt(tts.audioBuffer, 'wav');
    assert.equal(Buffer.isBuffer(opusBuf), true);
    assert.equal(opusBuf.subarray(0, 4).toString('ascii'), 'OggS');
});

test('WeeklyRecapImageService generates valid PNG card with task, expense, and attendance stats', async () => {
    const svc = new WeeklyRecapImageService({
        taskService: {
            async listOpenTasks() {
                return [
                    { id: 1, title: 'A', status: 'selesai' },
                    { id: 2, title: 'B', status: 'belum' }
                ];
            }
        },
        expenseService: {
            async getSummary() {
                return { total: 125000, count: 4, byCategory: [{ category: 'makan', total: 80000 }] };
            }
        },
        attendanceService: {
            async listAttendanceByDateRange() {
                return [{ id: 1, status: 'hadir' }, { id: 2, status: 'hadir' }, { id: 3, status: 'izin' }];
            }
        }
    });

    const recap = await svc.generateRecapImage(new Date('2026-11-22T09:00:00Z'));
    assert.equal(Buffer.isBuffer(recap.pngBuffer), true);
    assert.equal(recap.pngBuffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), true);
    assert.equal(recap.stats.tasks.doneCount, 1);
    assert.equal(recap.stats.tasks.openCount, 1);
    assert.equal(recap.stats.expenses.total, 125000);
    assert.equal(recap.stats.attendance.hadir, 2);
});

test('GoogleCalendarService generates .ics fallback and syncs via Google API OAuth refresh token', async () => {
    const icsService = new GoogleCalendarService({});
    const events = icsService.normalizeEvents({
        tasks: [{ id: 10, title: 'Makalah AI', deadline_at: '2026-12-05 23:59:00', status: 'belum' }],
        customEvents: [{ title: 'Rapat HMIF', start_at: '2026-12-06 14:00:00' }]
    });
    assert.equal(events.length, 2);

    const icsRes = await icsService.syncEvents(events);
    assert.equal(icsRes.mode, 'ics');
    const icsText = icsRes.icsBuffer.toString('utf8');
    assert.match(icsText, /BEGIN:VCALENDAR/);
    assert.match(icsText, /\[Deadline\] Makalah AI/);
    assert.match(icsText, /Rapat HMIF/);

    const calls = [];
    const apiService = new GoogleCalendarService({
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'rtok',
        fetchImpl: async (url) => {
            calls.push(url);
            if (url.includes('oauth2.googleapis.com')) {
                return { ok: true, async json() { return { access_token: 'access-123' }; } };
            }
            return { ok: true, async json() { return { id: 'evt-1', htmlLink: 'https://cal.example/evt-1' }; } };
        }
    });
    const apiRes = await apiService.syncEvents([events[0]]);
    assert.equal(apiRes.mode, 'google_api');
    assert.equal(apiRes.syncedCount, 1);
    assert.equal(calls.length, 2);
});

test('NikiBootstrap disables SelfUpgradeService by default and enables it only with ENABLE_SELF_UPGRADE=true', () => {
    const fakePool = { query: async () => [[], []], execute: async () => [{ insertId: 1 }] };
    const safeBoot = createNikiAssistant(fakePool, {});
    assert.equal(safeBoot.selfUpgradeService, null);

    const optInBoot = createNikiAssistant(fakePool, { ENABLE_SELF_UPGRADE: 'true' });
    assert.notEqual(optInBoot.selfUpgradeService, null);
});

test('NikiOrchestrator hides core self-upgrade tools when disabled and handles recap, calendar, focus, and voice replies', async () => {
    const wavBuf = createSilentWavBuffer();
    let seenToolNames = [];
    let turnCount = 0;

    const geminiClient = {
        async generateTurn({ tools }) {
            seenToolNames = tools[0].functionDeclarations.map(d => d.name);
            turnCount += 1;
            if (turnCount === 1) {
                return {
                    functionCalls: [
                        { id: '1', name: 'focus_timer', args: { action: 'start', minutes: 20, label: 'Kuis', break_minutes: 5 } },
                        { id: '2', name: 'get_weekly_visual_recap', args: {} },
                        { id: '3', name: 'sync_google_calendar', args: { custom_events: [{ title: 'Presentasi', start: '2026-12-07 10:00:00' }] } },
                        { id: '4', name: 'reply_with_voice', args: { enabled: true } }
                    ]
                };
            }
            return { text: 'Semua siap, timer jalan dan kartu rekap plus kalender udah aku kirim yaa.', functionCalls: [] };
        },
        async synthesizeSpeech() {
            return { audioBuffer: wavBuf, mimeType: 'audio/wav' };
        }
    };

    const focusTimerService = new FocusTimerService({
        setTimeoutFn: () => ({ unref() {} }),
        clearTimeoutFn: () => {}
    });
    const weeklyRecapService = new WeeklyRecapImageService({
        renderer: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    });
    const googleCalendarService = new GoogleCalendarService({});

    const orchestrator = new NikiOrchestrator({
        geminiClient,
        courseService: { async getEffectiveScheduleForDate() { return []; } },
        taskService: { async listOpenTasks() { return []; } },
        reminderService: { async listUpcomingPending() { return []; } },
        noteService: {},
        attendanceService: {},
        materialVaultService: {},
        focusTimerService,
        weeklyRecapService,
        googleCalendarService,
        selfUpgradeService: null
    });

    const reply = await orchestrator.handleUserTurn({
        chatJid: '628111@s.whatsapp.net',
        text: 'Mulai fokus 20 menit, kirim rekap, sync kalender dan bales pake suara'
    });

    assert.equal(seenToolNames.includes('request_core_patch'), false);
    assert.equal(seenToolNames.includes('inspect_codebase'), false);
    assert.equal(seenToolNames.includes('batch_add_courses'), true);
    assert.equal(reply.imageAttachments.length, 1);
    assert.equal(reply.attachments.length, 1);
    assert.equal(reply.attachments[0].fileName, 'niki-schedule.ics');
    assert.equal(Buffer.isBuffer(reply.voiceBuffer), true);
    assert.equal(reply.voiceBuffer.subarray(0, 4).toString('ascii'), 'OggS');
});

test('!status and !rekap commands dispatch system snapshot and weekly recap image', async () => {
    const sent = [];
    const mockSock = {
        user: { id: 'bot@s.whatsapp.net' },
        async sendMessage(jid, content) {
            sent.push({ jid, content });
        }
    };

    messageHandler.setNikiAssistant({
        async getHealthSnapshot() {
            return {
                primaryWatcherState: 'connected',
                primaryPendingCount: 2,
                learnedSkillsCount: 3,
                authorizedGuestsCount: 1,
                activeFocusTimers: 1,
                selfUpgradeEnabled: false
            };
        },
        async generateWeeklyRecapImage() {
            return {
                pngBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                caption: 'Rekap Mingguan'
            };
        }
    });

    await statusCommand.execute(mockSock, { key: { id: 'm1' } }, '628111@s.whatsapp.net');
    await rekapCommand.execute(mockSock, { key: { id: 'm2' } }, '628111@s.whatsapp.net');

    messageHandler.setNikiAssistant(null);

    assert.equal(sent.length, 2);
    assert.match(sent[0].content.text, /STATUS NIKI ASSISTANT/);
    assert.match(sent[0].content.text, /Dynamic Skills:\* 3 skill/);
    assert.equal(Buffer.isBuffer(sent[1].content.image), true);
    assert.equal(sent[1].content.caption, 'Rekap Mingguan');
});
