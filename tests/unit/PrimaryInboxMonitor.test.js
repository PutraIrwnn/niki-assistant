const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('path');

const PrimaryInboxMonitorService = require('../../src/assistant/services/PrimaryInboxMonitorService');
const {
    createPrimaryUpsertHandler,
    startPrimaryWatcher,
    formatPairingCode,
    isCredsPaired,
    cleanUnregisteredAuthDir
} = require('../../src/assistant/watcher/primaryWatcher');
const NikiOrchestrator = require('../../src/assistant/NikiOrchestrator');

test('PrimaryInboxMonitorService pre-filters chit-chat, classifies actionable messages, notifies owner, deduplicates, and confirms save via iya', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-inb-'));
    const inboxFile = path.join(tmpDir, 'primary_inbox.json');

    try {
        let geminiCalls = 0;
        let activePending = null;
        let createdTask = null;
        const sentNotifs = [];

        const pendingRepo = {
            async findActive() { return activePending && activePending.status === 'pending' ? activePending : null; },
            async create(data) {
                activePending = { id: 91, status: 'pending', ...data };
                return activePending;
            },
            async resolve(_id, status) {
                if (activePending) activePending.status = status;
            }
        };

        const monitor = new PrimaryInboxMonitorService({
            filePath: inboxFile,
            ownerJid: '628123456789@s.whatsapp.net',
            geminiClient: {
                async generateTurn({ contents }) {
                    geminiCalls++;
                    const text = contents[0].parts[0].text;
                    if (text.includes('promo diskon')) {
                        return { text: JSON.stringify({ is_actionable: false, kind: 'none' }) };
                    }
                    return {
                        text: '```json\n' + JSON.stringify({
                            is_actionable: true,
                            kind: 'task',
                            title: 'Laporan Praktikum Jarkom',
                            deadline_at: '2026-12-03 23:59',
                            remind_at: null,
                            summary: 'Pak Budi minta laporan dikumpulkan besok sebelum 23:59'
                        }) + '\n```'
                    };
                }
            },
            pendingRepo,
            taskService: {
                async getUpcomingTasks() { return []; },
                async createTask(data) {
                    createdTask = data;
                    return { id: 501, ...data };
                }
            },
            noteService: { async addNote(n) { return { id: 1, ...n }; } }
        });

        monitor.setBotSocket({
            async sendMessage(jid, content) {
                sentNotifs.push({ jid, content });
                return { key: { id: 'BOT-NOTIF-1' } };
            }
        });

        // 1. Short/casual chit-chat skipped before Gemini
        const casualRes = await monitor.handlePrimaryMessage({
            waMessageId: 'P1',
            chatJid: '628111222333@s.whatsapp.net',
            senderName: 'Budi',
            text: 'wkwk gas mabar'
        });
        assert.equal(casualRes.captured, false);
        assert.equal(casualRes.reason, 'prefilter_skipped');
        assert.equal(geminiCalls, 0);

        // 2. Non-actionable message even if containing a keyword
        const nonActionable = await monitor.handlePrimaryMessage({
            waMessageId: 'P2',
            chatJid: '628111222333@s.whatsapp.net',
            senderName: 'Shop',
            text: 'jangan lupa promo diskon besar besaran hari ini!'
        });
        assert.equal(nonActionable.captured, false);
        assert.equal(nonActionable.reason, 'not_actionable');
        assert.equal(geminiCalls, 1);

        // 3. Actionable task message -> saved + pending created + notified
        const captured = await monitor.handlePrimaryMessage({
            waMessageId: 'P3',
            chatJid: '1203630009@g.us',
            chatName: 'TI-24A',
            senderName: 'Pak Budi',
            isGroup: true,
            text: 'Tolong dikumpulkan laporan praktikum jarkom besok jam 23:59'
        });
        assert.equal(captured.captured, true);
        assert.equal(captured.notified, true);
        assert.equal(sentNotifs.length, 1);
        assert.match(sentNotifs[0].content.text, /Pak Budi di grup TI-24A/);
        assert.match(sentNotifs[0].content.text, /Laporan Praktikum Jarkom/);
        assert.equal(activePending?.action_type, 'save_inbox_item');

        // 4. Duplicate message ID ignored
        const dup = await monitor.handlePrimaryMessage({
            waMessageId: 'P3',
            chatJid: '1203630009@g.us',
            chatName: 'TI-24A',
            senderName: 'Pak Budi',
            isGroup: true,
            text: 'Tolong dikumpulkan laporan praktikum jarkom besok jam 23:59'
        });
        assert.equal(dup.captured, false);
        assert.equal(dup.reason, 'duplicate');

        // 5. Replying "iya" saves captured item into TaskService
        const orch = new NikiOrchestrator({
            geminiClient: { async generateTurn() { throw new Error('Should not call Gemini on iya confirmation'); } },
            pendingRepo,
            historyRepo: { async listRecent() { return []; }, async append() {} },
            courseService: { async getEffectiveScheduleForDate() { return []; } },
            taskService: { async getUpcomingTasks() { return []; } },
            noteService: {},
            attendanceService: {},
            materialVaultService: {},
            primaryInboxMonitor: monitor
        });

        const confirmReply = await orch.handleUserTurn({
            chatJid: '628123456789@s.whatsapp.net',
            text: 'iya'
        });
        assert.match(confirmReply.text, /Laporan Praktikum Jarkom/);
        assert.equal(createdTask?.title, 'Laporan Praktikum Jarkom');
        assert.equal(createdTask?.deadline_at, '2026-12-03 23:59');

        const savedList = await monitor.listCaptures({ status: 'saved' });
        assert.equal(savedList.length, 1);

        // 6. Chat filtering (ignore / whitelist / pause)
        await monitor.configure({ action: 'ignore_chat', chat_name: 'Keluarga' });
        assert.equal(monitor.isChatAllowed({ chatName: 'Grup Keluarga Besar' }), false);
        assert.equal(monitor.isChatAllowed({ chatName: 'TI-24A' }), true);

        await monitor.configure({ action: 'watch_only_chat', chat_name: 'TI-24A' });
        assert.equal(monitor.isChatAllowed({ chatName: 'Dosen Lain' }), false);
        assert.equal(monitor.isChatAllowed({ chatName: 'TI-24A' }), true);

        await monitor.configure({ action: 'pause' });
        assert.equal(monitor.isChatAllowed({ chatName: 'TI-24A' }), false);
        await monitor.configure({ action: 'resume' });
        await monitor.configure({ action: 'watch_all' });
        assert.equal(monitor.isChatAllowed({ chatName: 'Dosen Lain' }), true);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('primaryWatcher strictly stays passive, guards against bot self-loops, and formats pairing code', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-pw-'));
    try {
        assert.equal(formatPairingCode('abcd1234'), 'ABCD-1234');

        const monitor = new PrimaryInboxMonitorService({
            filePath: path.join(tmpDir, 'primary_inbox.json')
        });
        const forwarded = [];
        monitor.handlePrimaryMessage = async (evt) => {
            forwarded.push(evt);
            return { captured: false };
        };

        const botSock = { user: { id: '628555000111:2@s.whatsapp.net', lid: '77665544@lid' } };
        const handler = createPrimaryUpsertHandler({
            primaryInboxMonitor: monitor,
            botSock,
            resolveGroupSubject: async () => 'Kelas TI'
        });

        // Ignored: non-notify history sync
        await handler({
            type: 'append',
            messages: [{ key: { remoteJid: '628111@s.whatsapp.net', id: 'A1', fromMe: false }, message: { conversation: 'tugas besok' } }]
        });
        // Ignored: fromMe, status@broadcast, and message from botSock itself
        await handler({
            type: 'notify',
            messages: [
                { key: { remoteJid: '628111@s.whatsapp.net', id: 'A2', fromMe: true }, message: { conversation: 'tugas besok' } },
                { key: { remoteJid: 'status@broadcast', id: 'A3', fromMe: false }, message: { conversation: 'tugas besok' } },
                { key: { remoteJid: '628555000111@s.whatsapp.net', id: 'A4', fromMe: false }, message: { conversation: 'ada tugas dari pak budi' } },
                { key: { remoteJid: '12036301@g.us', participant: '77665544@lid', id: 'A5', fromMe: false }, message: { conversation: 'ada tugas' } }
            ]
        });
        assert.equal(forwarded.length, 0);

        // Accepted: real group message wrapped in ephemeralMessage
        await handler({
            type: 'notify',
            messages: [{
                key: { remoteJid: '12036301@g.us', participant: '628999111222@s.whatsapp.net', id: 'A6', fromMe: false },
                pushName: 'Ketua Kelas',
                message: {
                    ephemeralMessage: {
                        message: { conversation: 'Besok dikumpulkan tugas basis data jam 10' }
                    }
                }
            }]
        });
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].chatName, 'Kelas TI');
        assert.equal(forwarded[0].senderName, 'Ketua Kelas');

        // Verify startPrimaryWatcher uses Browsers.ubuntu('Chrome'), waits for qr before pairing code, and stays passive
        let primarySendCalled = false;
        let primaryReadCalled = false;
        let capturedSocketConfig = null;
        let pairingCodeCalls = 0;
        const handlers = new Map();
        const fakePrimarySock = {
            ev: {
                on(evt, fn) { handlers.set(evt, fn); }
            },
            async requestPairingCode(phone) {
                pairingCodeCalls++;
                assert.equal(phone, '628123456789');
                return 'ABCD1234';
            },
            async sendMessage() { primarySendCalled = true; },
            async readMessages() { primaryReadCalled = true; }
        };

        const watcher = await startPrimaryWatcher({
            primaryInboxMonitor: monitor,
            botSock: { ...botSock, async sendMessage() {} },
            ownerJid: '628123456789@s.whatsapp.net',
            env: { PRIMARY_AUTH_MODE: 'pairing', PRIMARY_AUTH_DIR: path.join(tmpDir, 'unused_auth') },
            makeWASocketImpl: (cfg) => {
                capturedSocketConfig = cfg;
                return fakePrimarySock;
            },
            useMultiFileAuthStateImpl: async () => ({ state: { creds: { registered: false } }, saveCreds: async () => {} }),
            fetchLatestBaileysVersionImpl: async () => ({ version: [2, 3000, 1] })
        });

        assert.deepEqual(capturedSocketConfig.browser, ['Ubuntu', 'Chrome', '22.04.4']);

        // Connecting alone must NOT trigger requestPairingCode prematurely
        handlers.get('connection.update')({ connection: 'connecting' });
        await new Promise(r => setTimeout(r, 600));
        assert.equal(pairingCodeCalls, 0);

        // Once qr arrives, requestPairingCode triggers after 500ms settle
        handlers.get('connection.update')({ qr: 'QR_TOKEN' });
        await new Promise(r => setTimeout(r, 650));
        assert.equal(pairingCodeCalls, 1);

        handlers.get('connection.update')({ connection: 'open' });
        assert.equal(monitor.connectionState, 'connected');
        assert.equal(primarySendCalled, false);
        assert.equal(primaryReadCalled, false);
        watcher.stop();
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('Guest role cannot view or call primary inbox monitor tools', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-inb-guest-'));
    try {
        const monitor = new PrimaryInboxMonitorService({
            filePath: path.join(tmpDir, 'primary_inbox.json')
        });
        let seenTools = [];
        let round = 0;

        const orch = new NikiOrchestrator({
            geminiClient: {
                async generateTurn({ tools }) {
                    round++;
                    seenTools = tools[0].functionDeclarations.map(d => d.name);
                    if (round === 1) {
                        return {
                            functionCalls: [{ name: 'list_inbox_captures', args: {} }],
                            rawContent: { role: 'model', parts: [] }
                        };
                    }
                    return { text: 'Maaf itu khusus owner ya.', functionCalls: [] };
                }
            },
            pendingRepo: { async findActive() { return null; } },
            historyRepo: { async listRecent() { return []; }, async append() {} },
            courseService: { async getEffectiveScheduleForDate() { return []; } },
            taskService: { async getUpcomingTasks() { return []; } },
            noteService: {},
            attendanceService: {},
            materialVaultService: {},
            primaryInboxMonitor: monitor
        });

        await orch.handleUserTurn({
            chatJid: '6285611112222@s.whatsapp.net',
            text: 'cek inbox wa utama owner dong',
            senderRole: 'guest',
            guestProfile: { name: 'Sayang', canViewSchedule: false }
        });

        assert.equal(seenTools.includes('list_inbox_captures'), false);
        assert.equal(seenTools.includes('save_inbox_capture'), false);
        assert.equal(seenTools.includes('configure_primary_watcher'), false);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('isCredsPaired and cleanUnregisteredAuthDir preserve QR-paired sessions even when registered=false', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-creds-'));
    try {
        const qrAuthDir = path.join(tmpDir, 'qr_paired');
        await fs.mkdir(qrAuthDir, { recursive: true });
        await fs.writeFile(path.join(qrAuthDir, 'creds.json'), JSON.stringify({
            registered: false,
            me: { id: '628123456789:5@s.whatsapp.net', name: 'Putra' },
            account: { details: 'abc' }
        }));
        assert.equal(isCredsPaired(JSON.parse(await fs.readFile(path.join(qrAuthDir, 'creds.json'), 'utf8'))), true);
        await cleanUnregisteredAuthDir(qrAuthDir);
        await fs.access(path.join(qrAuthDir, 'creds.json'));

        const staleAuthDir = path.join(tmpDir, 'stale_half');
        await fs.mkdir(staleAuthDir, { recursive: true });
        await fs.writeFile(path.join(staleAuthDir, 'creds.json'), JSON.stringify({
            registered: false,
            me: { id: '628123456789@s.whatsapp.net', name: '~' }
        }));
        await cleanUnregisteredAuthDir(staleAuthDir);
        await assert.rejects(() => fs.access(staleAuthDir));
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('PrimaryInboxMonitor logs notifications to historyRepo and orchestrator injects cancelled pending context without hallucinating', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-inbox-ctx-'));
    try {
        const filePath = path.join(tmpDir, 'primary_inbox.json');
        const history = [];
        const historyRepo = {
            async append(entry) {
                history.push({ ...entry, created_at: new Date() });
            },
            async listRecent() {
                return history.slice(-12);
            }
        };

        let pendingRow = null;
        const pendingRepo = {
            async create(data) {
                pendingRow = { id: 99, ...data };
                return pendingRow;
            },
            async findActive() {
                return pendingRow;
            },
            async resolve(id, status) {
                if (pendingRow && pendingRow.id === id) {
                    pendingRow = { ...pendingRow, resolved: status };
                    const resolvedCopy = pendingRow;
                    pendingRow = null;
                    return resolvedCopy;
                }
                return null;
            }
        };

        const geminiClient = {
            capturedTurns: [],
            async generateTurn({ systemInstruction, contents }) {
                geminiClient.capturedTurns.push({ systemInstruction, contents });
                if (this.capturedTurns.length === 1) {
                    return {
                        text: JSON.stringify({
                            is_actionable: true,
                            kind: 'task',
                            title: 'Pendaftaran KP',
                            deadline_at: '2026-12-31 23:59',
                            remind_at: null,
                            summary: 'Deadline pendaftaran KP 31 Desember'
                        })
                    };
                }
                return { text: 'Oke sip, info pendaftaran KP-nya gak aku simpen ya.', functionCalls: [] };
            }
        };

        const monitor = new PrimaryInboxMonitorService({
            filePath,
            geminiClient,
            pendingRepo,
            historyRepo,
            ownerJid: '628123456789@s.whatsapp.net'
        });
        monitor.setBotSocket({
            async sendMessage() {
                return { key: { id: 'NOTIF_KP_1' } };
            }
        });

        const capRes = await monitor.handlePrimaryMessage({
            waMessageId: 'PRIMARY_KP_1',
            chatJid: '12036301@g.us',
            chatName: 'Info Akademik',
            senderName: 'Admin Prodi',
            isGroup: true,
            text: 'Perhatian teman-teman, deadline pendaftaran KP paling lambat 31 Desember.'
        });
        assert.equal(capRes.captured, true);
        assert.equal(capRes.notified, true);
        assert.equal(history.length, 1);
        assert.equal(history[0].role, 'model');
        assert.match(history[0].message, /Pendaftaran KP/);

        const orch = new NikiOrchestrator({
            geminiClient,
            pendingRepo,
            historyRepo,
            courseService: { async getEffectiveScheduleForDate() { return []; } },
            taskService: { async getUpcomingTasks() { return []; } },
            noteService: {},
            attendanceService: {},
            materialVaultService: {},
            primaryInboxMonitor: monitor
        });

        const reply = await orch.handleUserTurn({
            chatJid: '628123456789@s.whatsapp.net',
            text: 'gua udah kp nik jadi gaperlu di masukin'
        });
        assert.match(reply.text, /Pendaftaran KP|gak aku simpen/i);
        assert.equal(capRes.item.status, 'dismissed');

        const orchTurn = geminiClient.capturedTurns[1];
        const lastUserText = orchTurn.contents[orchTurn.contents.length - 1].parts[0].text;
        assert.match(lastUserText, /Aksi konfirmasi pending yang barusan dilewati\/ditolak user/);
        assert.match(lastUserText, /Pendaftaran KP/);
        assert.match(orchTurn.systemInstruction, /DILARANG mengarang detail tambahan/);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('NikiOrchestrator confirms save_inbox_item on elongated "iyaa simpen..." without calling Gemini, and delegates "iya ubah..." to Gemini', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-inbox-iyaa-'));
    try {
        const filePath = path.join(tmpDir, 'primary_inbox.json');
        let pendingRow = null;
        const pendingRepo = {
            async create(data) {
                pendingRow = { id: 101, status: 'pending', ...data };
                return pendingRow;
            },
            async findActive() {
                return pendingRow && pendingRow.status === 'pending' ? pendingRow : null;
            },
            async resolve(id, status) {
                if (pendingRow && pendingRow.id === id) {
                    pendingRow.status = status;
                }
                return pendingRow;
            }
        };
        const createdReminders = [];
        const reminderService = {
            async listUpcomingPending() { return []; },
            async createPersonalReminder(input) {
                createdReminders.push(input);
                return { id: 1, ...input };
            }
        };

        let geminiCalls = 0;
        const monitor = new PrimaryInboxMonitorService({
            filePath,
            geminiClient: {
                async generateTurn() {
                    return {
                        text: JSON.stringify({
                            is_actionable: true,
                            kind: 'reminder',
                            title: 'Rapat Div Acara di Lab',
                            deadline_at: '2026-12-03 10:40',
                            remind_at: null,
                            summary: 'Rapat besok jam 10.40 di lab'
                        })
                    };
                }
            },
            pendingRepo,
            reminderService,
            ownerJid: '628123456789@s.whatsapp.net'
        });

        await monitor.handlePrimaryMessage({
            waMessageId: 'PRIMARY_LAB_1',
            chatJid: '12036302@g.us',
            chatName: 'Div Acara',
            senderName: 'muhammad sam',
            isGroup: true,
            text: 'besok jam 10.40 yaa di lab'
        });

        const orch = new NikiOrchestrator({
            geminiClient: {
                async generateTurn() {
                    geminiCalls++;
                    return { text: 'Oke, diubah ya.', functionCalls: [] };
                }
            },
            pendingRepo,
            historyRepo: { async listRecent() { return []; }, async append() {} },
            courseService: { async getEffectiveScheduleForDate() { return []; } },
            taskService: { async getUpcomingTasks() { return []; } },
            noteService: {},
            attendanceService: {},
            materialVaultService: {},
            reminderService,
            primaryInboxMonitor: monitor
        });

        const confirmReply = await orch.handleUserTurn({
            chatJid: '628123456789@s.whatsapp.net',
            text: 'iyaa simpen ke agenda aku buat besok yaa'
        });
        assert.match(confirmReply.text, /Rapat Div Acara di Lab/);
        assert.equal(geminiCalls, 0);
        assert.equal(createdReminders.length, 1);
        assert.equal(pendingRow.status, 'confirmed');

        // Edit modifier after affirmative should fall through to Gemini instead of blind confirm
        await pendingRepo.create({
            chat_jid: '628123456789@s.whatsapp.net',
            action_type: 'save_inbox_item',
            payload: { capture_id: 'dummy' },
            summary: 'dummy'
        });
        const editReply = await orch.handleUserTurn({
            chatJid: '628123456789@s.whatsapp.net',
            text: 'iya tapi ubah jamnya ke 11'
        });
        assert.equal(geminiCalls, 1);
        assert.match(editReply.text, /diubah/i);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('PrimaryInboxMonitorService checks registered schedules/tasks/reminders, surfaces schedule_note, and blocks same-chat/existing duplicates', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-inbox-ctx2-'));
    try {
        const filePath = path.join(tmpDir, 'primary_inbox.json');
        const sentNotifs = [];
        const seenInstructions = [];
        let activePending = null;

        const pendingRepo = {
            async findActive() { return activePending; },
            async create(data) {
                activePending = { id: 201, status: 'pending', ...data };
                return activePending;
            }
        };

        const courseService = {
            courseRepo: {
                async listCourses() {
                    return [{
                        id: 1,
                        name: 'Sistem Pendukung Keputusan',
                        alias: 'SPK',
                        lecturer: 'Shofa Shofiah Hilabi',
                        schedules: [{ day_of_week: 4, start_time: '08:00:00', end_time: '10:30:00', room: 'Lab 2' }]
                    }];
                }
            },
            async getEffectiveScheduleForDate() { return []; }
        };

        const taskService = {
            async getUpcomingTasks() {
                return [{ id: 10, title: 'Sosialisasi Divisi Humas', deadline_at: '2026-12-03 23:59' }];
            }
        };

        const reminderService = {
            async listUpcomingPending() { return []; }
        };

        const monitor = new PrimaryInboxMonitorService({
            filePath,
            ownerJid: '628123456789@s.whatsapp.net',
            pendingRepo,
            courseService,
            taskService,
            reminderService,
            geminiClient: {
                async generateTurn({ systemInstruction, contents }) {
                    seenInstructions.push(systemInstruction);
                    const prompt = contents[0].parts[0].text;
                    if (prompt.includes('share goole meet')) {
                        return {
                            text: JSON.stringify({
                                is_actionable: true,
                                kind: 'reminder',
                                title: 'Google Meet SPK',
                                deadline_at: '2026-12-02 19:00',
                                remind_at: null,
                                summary: 'Dosen share Google Meet jam 7 malam',
                                schedule_note: 'Di jadwalmu Sistem Pendukung Keputusan itu hari Kamis 08:00-10:30, bukan Selasa 19:00 WIB.'
                            })
                        };
                    }
                    if (prompt.includes('presentasi lagi')) {
                        return {
                            text: JSON.stringify({
                                is_actionable: true,
                                kind: 'reminder',
                                title: 'Persiapan Presentasi SPK',
                                deadline_at: '2026-12-02 19:30',
                                remind_at: null,
                                summary: 'Follow up presentasi SPK di hari yang sama',
                                schedule_note: null
                            })
                        };
                    }
                    return {
                        text: JSON.stringify({
                            is_actionable: true,
                            kind: 'reminder',
                            title: 'Sosialisasi Divisi Humas',
                            deadline_at: '2026-12-03 23:59',
                            remind_at: null,
                            summary: 'Besok sosialisasi dengan Divisi Humas',
                            schedule_note: null
                        })
                    };
                }
            }
        });

        monitor.setBotSocket({
            async sendMessage(jid, content) {
                sentNotifs.push({ jid, content });
                return { key: { id: `N-${sentNotifs.length}` } };
            }
        });

        // 1. Mismatched schedule surfaces schedule_note and includes courses in systemInstruction
        const res1 = await monitor.handlePrimaryMessage({
            waMessageId: 'SPK-1',
            chatJid: '12036309@g.us',
            chatName: 'MK SISTEM PENDUKUNG KEPUTUSAN',
            senderName: 'Shofa Shofiah Hilabi',
            isGroup: true,
            text: 'Nt jam 7 an aja ya share goole meet nya'
        });
        assert.equal(res1.captured, true);
        assert.equal(res1.notified, true);
        assert.match(seenInstructions[0], /Sistem Pendukung Keputusan/);
        assert.match(seenInstructions[0], /Kamis 08:00-10:30/);
        assert.match(sentNotifs[0].content.text, /Catatan jadwal: Di jadwalmu Sistem Pendukung Keputusan/);

        // 2. Follow-up message in same group & same date within cooldown -> blocked as duplicate_recent_capture
        const res2 = await monitor.handlePrimaryMessage({
            waMessageId: 'SPK-2',
            chatJid: '12036309@g.us',
            chatName: 'MK SISTEM PENDUKUNG KEPUTUSAN',
            senderName: 'Shofa Shofiah Hilabi',
            isGroup: true,
            text: 'jangan lupa presentasi lagi jam 7.30 ya'
        });
        assert.equal(res2.captured, false);
        assert.equal(res2.reason, 'duplicate_recent_capture');
        assert.equal(sentNotifs.length, 1);

        // 3. Topic already present in upcomingTasks on same date -> blocked as already_scheduled
        const res3 = await monitor.handlePrimaryMessage({
            waMessageId: 'HUMAS-1',
            chatJid: '12036310@g.us',
            chatName: 'Div Acara',
            senderName: 'muhammad sam',
            isGroup: true,
            text: 'besok sosialisasi yaa sama divisi humas jam 23:59'
        });
        assert.equal(res3.captured, false);
        assert.equal(res3.reason, 'already_scheduled');
        assert.equal(sentNotifs.length, 1);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});
