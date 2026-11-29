const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const WeatherService = require('../../src/assistant/services/WeatherService');
const TaskService = require('../../src/assistant/services/TaskService');
const SkillManagerService = require('../../src/assistant/services/SkillManagerService');
const SelfUpgradeService = require('../../src/assistant/services/SelfUpgradeService');
const NikiOrchestrator = require('../../src/assistant/NikiOrchestrator');

test('WeatherService supports multi-city geocoding and handles unknown cities gracefully', async () => {
    const calls = [];
    const fetchMock = async (urlStr) => {
        calls.push(urlStr);
        const u = new URL(urlStr);
        if (u.hostname === 'geocoding-api.open-meteo.com') {
            const name = u.searchParams.get('name');
            if (name === 'Semarang') {
                return {
                    ok: true,
                    async json() {
                        return {
                            results: [{
                                name: 'Semarang',
                                admin1: 'Jawa Tengah',
                                country: 'Indonesia',
                                latitude: -6.9932,
                                longitude: 110.4203
                            }]
                        };
                    }
                };
            }
            return { ok: true, async json() { return { results: [] }; } };
        }
        return {
            ok: true,
            async json() {
                return {
                    current: { temperature_2m: 31, apparent_temperature: 34, relative_humidity_2m: 72, weather_code: 2 },
                    hourly: {
                        time: ['2026-11-29T10:00', '2026-11-29T14:00'],
                        uv_index: [6.2, 8.1],
                        precipitation_probability: [10, 65],
                        weather_code: [2, 61]
                    },
                    daily: { temperature_2m_min: [25], temperature_2m_max: [33], uv_index_max: [8.1] }
                };
            }
        };
    };

    const ws = new WeatherService({ fetchImpl: fetchMock });
    const now = new Date('2026-11-29T03:00:00Z'); // 10:00 WIB

    const defaultRes = await ws.getForecast(now);
    assert.equal(defaultRes.ok, true);
    assert.equal(defaultRes.city, 'Karawang');

    const smgRes = await ws.getForecast(now, { city: 'Semarang' });
    assert.equal(smgRes.ok, true);
    assert.equal(smgRes.city, 'Semarang');
    assert.equal(smgRes.region, 'Jawa Tengah');
    assert.ok(calls.some(c => c.includes('latitude=-6.9932')));

    const unknownRes = await ws.getForecast(now, { city: 'KotaFiktifXYZ' });
    assert.equal(unknownRes.ok, false);
    assert.match(unknownRes.error, /tidak ditemukan/i);
});

test('NikiOrchestrator passes city arg to get_weather and resolves task_query cleanly', async () => {
    let weatherOptions = null;
    let markedId = null;

    const tasks = [
        { id: 11, course_id: 1, title: 'Laporan Praktikum Algoritma', status: 'belum', deadline_at: '2026-12-01 23:59:00', notes: '' },
        { id: 12, course_id: 2, title: 'Makalah Basis Data', status: 'belum', deadline_at: '2026-12-02 23:59:00', notes: '' },
        { id: 13, course_id: 2, title: 'Tugas Basis Data Lanjutan', status: 'belum', deadline_at: '2026-12-03 23:59:00', notes: '' }
    ];

    const taskRepo = {
        async listTasks() { return tasks; },
        async findTaskById(id) { return tasks.find(t => t.id === id) || null; },
        async listSteps() { return []; },
        async updateTask(id, patch) {
            const t = tasks.find(x => x.id === id);
            if (t) Object.assign(t, patch);
            return t;
        }
    };
    const taskService = new TaskService(taskRepo, {
        async cancelByTaskId() {}
    });
    const origMarkDone = taskService.markTaskDone.bind(taskService);
    taskService.markTaskDone = async (id) => {
        markedId = id;
        return origMarkDone(id);
    };

    let round = 0;
    const orch = new NikiOrchestrator({
        geminiClient: {
            async generateTurn({ contents }) {
                round++;
                if (round === 1) {
                    return {
                        functionCalls: [
                            { name: 'get_weather', args: { city: 'Semarang' } },
                            { name: 'complete_task_or_reminder', args: { task_query: 'algoritma' } },
                            { name: 'complete_task_or_reminder', args: { task_query: 'basis data' } },
                            { name: 'complete_task_or_reminder', args: {} }
                        ],
                        rawContent: { role: 'model', parts: [] }
                    };
                }
                const lastParts = contents[contents.length - 1].parts;
                assert.equal(lastParts[0].functionResponse.response.city, 'Semarang');
                assert.equal(lastParts[1].functionResponse.response.success, true);
                assert.equal(lastParts[1].functionResponse.response.task.status, 'selesai');
                assert.equal(lastParts[2].functionResponse.response.success, false);
                assert.equal(lastParts[2].functionResponse.response.candidates.length, 2);
                assert.equal(lastParts[3].functionResponse.response.success, false);
                return { text: 'Cuaca Semarang cerah dan tugas Algoritma udah kelar ya!', functionCalls: [] };
            }
        },
        pendingRepo: { async findActive() { return null; } },
        historyRepo: { async listRecent() { return []; }, async append() {} },
        courseService: {
            async getEffectiveScheduleForDate() { return []; },
            courseRepo: { async listCourses() { return [{ id: 1, name: 'Algoritma Pemrograman', alias: 'Algo' }]; } }
        },
        taskService,
        noteService: {},
        attendanceService: {},
        materialVaultService: {},
        weatherService: {
            async getForecast(_now, opts) {
                weatherOptions = opts;
                return { ok: true, city: opts?.city || 'Karawang', currentTempC: 30 };
            }
        }
    });

    const reply = await orch.handleUserTurn({
        chatJid: 'owner@s.whatsapp.net',
        text: 'cuaca semarang gimana? oh iya tugas algoritma udah selesai'
    });
    assert.deepEqual(weatherOptions, { city: 'Semarang' });
    assert.equal(markedId, 11);
    assert.match(reply.text, /Semarang/);
});

test('SkillManagerService supports Hermes-style progressive disclosure, syntax validation, and single-turn hot-loading', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-skills-test-'));
    try {
        const skillMgr = new SkillManagerService({ skillsDir: tmpDir });

        await assert.rejects(
            () => skillMgr.upsertSkill({
                slug: 'bad_syntax',
                name: 'Bad',
                description: 'Broken JS',
                instructions_md: '# Bad',
                handler_code: 'module.exports = { execute( {'
            }),
            /Unexpected/
        );

        let round = 0;
        const seenToolsPerRound = [];
        const orch = new NikiOrchestrator({
            geminiClient: {
                async generateTurn({ tools }) {
                    round++;
                    const declNames = tools[0].functionDeclarations.map(d => d.name);
                    seenToolsPerRound.push(declNames);
                    if (round === 1) {
                        assert.equal(declNames.includes('skill_hitung_ipk'), false);
                        return {
                            functionCalls: [{
                                name: 'upsert_skill',
                                args: {
                                    slug: 'hitung_ipk',
                                    name: 'Hitung IPK',
                                    description: 'Menghitung IPK dari daftar nilai dan SKS',
                                    instructions_md: '# Hitung IPK\nGunakan bobot standar.',
                                    parameters_schema: {
                                        type: 'object',
                                        properties: {
                                            items: { type: 'array' }
                                        }
                                    },
                                    handler_code: `module.exports = {
                                        async execute(args) {
                                            const items = args.items || [];
                                            let totalSks = 0;
                                            let totalBobot = 0;
                                            for (const it of items) {
                                                totalSks += Number(it.sks);
                                                totalBobot += Number(it.sks) * Number(it.bobot);
                                            }
                                            return { ipk: totalSks ? Number((totalBobot / totalSks).toFixed(2)) : 0 };
                                        }
                                    };`,
                                    smoke_test_args: { items: [{ sks: 3, bobot: 4 }] }
                                }
                            }],
                            rawContent: { role: 'model', parts: [] }
                        };
                    }
                    if (round === 2) {
                        assert.equal(declNames.includes('skill_hitung_ipk'), true);
                        return {
                            functionCalls: [{
                                name: 'skill_hitung_ipk',
                                args: { items: [{ sks: 3, bobot: 4 }, { sks: 3, bobot: 3 }] }
                            }],
                            rawContent: { role: 'model', parts: [] }
                        };
                    }
                    return { text: 'IPK kamu 3.5 ya, barusan sekalian aku simpan jadi skill baru.', functionCalls: [] };
                }
            },
            pendingRepo: { async findActive() { return null; } },
            historyRepo: { async listRecent() { return []; }, async append() {} },
            courseService: { async getEffectiveScheduleForDate() { return []; } },
            taskService: { async getUpcomingTasks() { return []; } },
            noteService: {},
            attendanceService: {},
            materialVaultService: {},
            skillManagerService: skillMgr
        });

        const res = await orch.handleUserTurn({
            chatJid: 'owner@s.whatsapp.net',
            text: 'tolong buatin fitur hitung IPK lalu hitungin 3 sks A dan 3 sks B'
        });
        assert.match(res.text, /3\.5/);
        assert.equal(seenToolsPerRound.length, 3);

        const summaries = await skillMgr.getPromptSummaries();
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0].tool_name, 'skill_hitung_ipk');

        const full = await skillMgr.readSkill('hitung_ipk');
        assert.match(full.instructions_md, /Hitung IPK/);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('SelfUpgradeService enforces path guards, verifies patches via staged tests, creates backups, and rolls back', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-upgrade-test-'));
    try {
        await fs.mkdir(path.join(tmpRoot, 'src'), { recursive: true });
        await fs.mkdir(path.join(tmpRoot, 'tests', 'unit'), { recursive: true });
        await fs.writeFile(path.join(tmpRoot, '.env'), 'SECRET=topsecret\n', 'utf8');
        await fs.writeFile(path.join(tmpRoot, 'src', 'greeter.js'), 'exports.greet = () => "halo";\r\n', 'utf8');
        await fs.writeFile(
            path.join(tmpRoot, 'tests', 'unit', 'greeter.test.js'),
            `const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { greet } = require('../../src/greeter');\ntest('greet', () => { assert.equal(greet(), 'halo'); });\n`,
            'utf8'
        );

        const upgrader = new SelfUpgradeService({
            projectRoot: tmpRoot,
            backupsDir: path.join(tmpRoot, 'storage', 'backups'),
            enableProcessRestart: false
        });

        // 1. Security guards
        assert.throws(() => upgrader.resolveSafePath('.env'), /terproteksi/i);
        assert.throws(() => upgrader.resolveSafePath('../outside.js'), /di luar project/i);
        assert.throws(() => upgrader.resolveSafePath('index.js', { allowWrite: true }), /src\/ atau tests\//i);
        assert.throws(() => upgrader.validateNpmPackages(['axios; rm -rf /']), /tidak valid/i);
        assert.throws(() => upgrader.validateNpmPackages(['--global']), /tidak valid/i);

        // 2. Inspect codebase
        const listRes = await upgrader.inspectCodebase({ action: 'list_files' });
        assert.equal(listRes.files.includes('src/greeter.js'), true);
        assert.equal(listRes.files.includes('.env'), false);

        const readRes = await upgrader.inspectCodebase({ action: 'read_file', file_path: 'src/greeter.js' });
        assert.match(readRes.content, /exports\.greet/);

        // 3. Staged test failure leaves live file untouched
        const failedStage = await upgrader.prepareAndVerifyCorePatch({
            summary: 'Break greeter without updating test',
            changes: [{
                file_path: 'src/greeter.js',
                mode: 'replace',
                target: 'exports.greet = () => "halo";',
                replacement: 'exports.greet = () => "hai";'
            }]
        });
        assert.equal(failedStage.ok, false);
        assert.equal(failedStage.stage, 'test_failed');
        assert.match(await fs.readFile(path.join(tmpRoot, 'src', 'greeter.js'), 'utf8'), /"halo"/);

        // 4. Passing staged patch -> apply -> backup -> rollback
        const passingStage = await upgrader.prepareAndVerifyCorePatch({
            summary: 'Update greeter and its test',
            changes: [
                {
                    file_path: 'src/greeter.js',
                    mode: 'replace',
                    target: 'exports.greet = () => "halo";',
                    replacement: 'exports.greet = () => "halo baru";'
                },
                {
                    file_path: 'tests/unit/greeter.test.js',
                    mode: 'replace',
                    target: "assert.equal(greet(), 'halo');",
                    replacement: "assert.equal(greet(), 'halo baru');"
                }
            ]
        });
        assert.equal(passingStage.ok, true);
        assert.equal(passingStage.testPassed, true);

        const applied = await upgrader.applyConfirmedCorePatch(passingStage.payload);
        assert.ok(applied.backupId);
        assert.match(await fs.readFile(path.join(tmpRoot, 'src', 'greeter.js'), 'utf8'), /halo baru/);

        const backups = await upgrader.listBackups();
        assert.equal(backups.length, 1);
        assert.equal(backups[0].backupId, applied.backupId);

        const rolledBack = await upgrader.applyConfirmedRollback({ backup_id: applied.backupId });
        assert.equal(rolledBack.backupId, applied.backupId);
        assert.match(await fs.readFile(path.join(tmpRoot, 'src', 'greeter.js'), 'utf8'), /"halo"/);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
});
