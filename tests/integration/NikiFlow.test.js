const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { normalizePhone, isOwnerDm } = require('../../src/assistant/utils/ownerGate');
const { createNikiAssistant } = require('../../src/assistant/NikiBootstrap');
const { handleMessage, setNikiAssistant } = require('../../src/handlers/messageHandler');
const db = require('../../src/config/db');

test.after(async () => {
    await db.end();
});

test('normalizePhone strips device/domain suffixes, non-digits, and converts leading 08 to 628', () => {
    assert.equal(normalizePhone('628123456789@s.whatsapp.net'), '628123456789');
    assert.equal(normalizePhone('628123456789:12@s.whatsapp.net'), '628123456789');
    assert.equal(normalizePhone('0812-3456-789'), '628123456789');
    assert.equal(normalizePhone('+62 812 3456 789'), '628123456789');
    assert.equal(normalizePhone(''), '');
    assert.equal(normalizePhone(null), '');
});

test('isOwnerDm matches @s.whatsapp.net, device suffix, 08->628, and Baileys v7 @lid with remoteJidAlt/senderPn while rejecting groups, broadcasts, fromMe, and strangers', () => {
    assert.equal(isOwnerDm({ key: { remoteJid: '628123456789@s.whatsapp.net', fromMe: false } }, '628123456789'), true);
    assert.equal(isOwnerDm({ key: { remoteJid: '628123456789:12@s.whatsapp.net', fromMe: false } }, '08123456789'), true);
    assert.equal(isOwnerDm({ key: { remoteJid: '12345@lid', remoteJidAlt: '628123456789@s.whatsapp.net', fromMe: false } }, '628123456789@s.whatsapp.net'), true);
    assert.equal(isOwnerDm({ key: { remoteJid: '12345@lid', senderPn: '628123456789:4@s.whatsapp.net', fromMe: false } }, '08123456789'), true);

    assert.equal(isOwnerDm({ key: { remoteJid: '999999@s.whatsapp.net', fromMe: false } }, '628123456789'), false);
    assert.equal(isOwnerDm({ key: { remoteJid: '120363000@g.us', participant: '628123456789@s.whatsapp.net', fromMe: false } }, '628123456789'), false);
    assert.equal(isOwnerDm({ key: { remoteJid: 'status@broadcast', participant: '628123456789@s.whatsapp.net', fromMe: false } }, '628123456789'), false);
    assert.equal(isOwnerDm({ key: { remoteJid: '628123456789@s.whatsapp.net', fromMe: true } }, '628123456789'), false);
    assert.equal(isOwnerDm({ key: { remoteJid: '628123456789@s.whatsapp.net', fromMe: false } }, ''), false);
});

test('handleMessage routes non-! owner DM to Niki while keeping ! commands working and ignoring strangers', async (t) => {
    const prevOwner = process.env.OWNER_JID;
    t.after(() => {
        process.env.OWNER_JID = prevOwner || '';
        setNikiAssistant(null);
    });

    const replies = [];
    const fakeSock = {
        async sendMessage(jid, payload, opts) {
            replies.push({ jid, payload, opts });
            return { key: { id: `R${replies.length}` } };
        },
        async sendPresenceUpdate() {}
    };

    let nikiCalledWith = null;
    setNikiAssistant({
        async handleIncoming(sock, msg, ctx) {
            nikiCalledWith = ctx;
            return { text: 'Siap bro, udah dicatet!' };
        }
    });

    process.env.OWNER_JID = '628123456789';

    // Non-! DM from owner -> Niki
    await handleMessage(fakeSock, {
        key: { id: 'M1', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: { conversation: 'ingetin tugas algo besok' }
    });
    assert.equal(nikiCalledWith.text, 'ingetin tugas algo besok');
    assert.equal(nikiCalledWith.chatJid, '628123456789@s.whatsapp.net');
    assert.equal(replies[0].payload.text, 'Siap bro, udah dicatet!');

    // Legacy !ping -> command handler, not Niki
    nikiCalledWith = null;
    await handleMessage(fakeSock, {
        key: { id: 'M2', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: { conversation: '!ping' }
    });
    assert.equal(nikiCalledWith, null);
    assert.equal(replies[1].payload.text, 'pong!');

    // Non-! DM from stranger -> ignored by Niki
    nikiCalledWith = null;
    await handleMessage(fakeSock, {
        key: { id: 'M3', remoteJid: '628999999999@s.whatsapp.net', fromMe: false },
        message: { conversation: 'halo siapa ini' }
    });
    assert.equal(nikiCalledWith, null);
    assert.equal(replies.length, 2);
});

test('handleMessage forwards media-only owner DM, quoted media/stanzaId, unwraps ephemeral containers, sends attachments, and tolerates download errors', async (t) => {
    const prevOwner = process.env.OWNER_JID;
    t.after(() => {
        process.env.OWNER_JID = prevOwner || '';
        setNikiAssistant(null);
    });

    process.env.OWNER_JID = '08123456789';

    const replies = [];
    const downloadCalls = [];
    let shouldFailDownload = false;

    const fakeSock = {
        async updateMediaMessage() {},
        async downloadMediaMessage(container) {
            downloadCalls.push(container);
            if (shouldFailDownload) {
                throw new Error('media key expired');
            }
            return Buffer.from('FAKE_PDF_BYTES');
        },
        async sendMessage(jid, payload, opts) {
            replies.push({ jid, payload, opts });
            return { key: { id: `R${replies.length}` } };
        }
    };

    const calls = [];
    setNikiAssistant({
        async handleIncoming(sock, msg, ctx) {
            calls.push(ctx);
            if (ctx.text === 'kirim file') {
                return {
                    text: 'Ini filenya bro.',
                    attachments: [
                        {
                            buffer: Buffer.from('ATT_BYTES'),
                            fileName: 'slide-algo.pdf',
                            mimetype: 'application/pdf'
                        }
                    ]
                };
            }
            return { text: 'Media diterima!' };
        }
    });

    // 1. Media-only owner DM without caption inside ephemeralMessage
    await handleMessage(fakeSock, {
        key: { id: 'M_MEDIA', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: {
            ephemeralMessage: {
                message: {
                    documentMessage: {
                        fileName: 'pertemuan1.pdf',
                        mimetype: 'application/pdf'
                    }
                }
            }
        }
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, '');
    assert.equal(calls[0].media.fileName, 'pertemuan1.pdf');
    assert.equal(calls[0].media.mimetype, 'application/pdf');
    assert.equal(calls[0].media.buffer.toString(), 'FAKE_PDF_BYTES');

    // 2. Media-only non-owner DM -> ignored
    await handleMessage(fakeSock, {
        key: { id: 'M_STRANGER_MEDIA', remoteJid: '628777777777@s.whatsapp.net', fromMe: false },
        message: {
            imageMessage: { mimetype: 'image/jpeg' }
        }
    });
    assert.equal(calls.length, 1);

    // 3. Quoted media + stanzaId + attachment reply
    await handleMessage(fakeSock, {
        key: { id: 'M_QUOTED', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: {
            extendedTextMessage: {
                text: 'kirim file',
                contextInfo: {
                    stanzaId: 'REMINDER_MSG_99',
                    quotedMessage: {
                        imageMessage: { mimetype: 'image/png' }
                    }
                }
            }
        }
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].quotedStanzaId, 'REMINDER_MSG_99');
    assert.equal(calls[1].media.mimetype, 'image/png');
    assert.ok(replies.some(r => r.payload.text === 'Ini filenya bro.'));
    assert.ok(replies.some(r =>
        Buffer.isBuffer(r.payload.document) &&
        r.payload.fileName === 'slide-algo.pdf' &&
        r.payload.mimetype === 'application/pdf'
    ));

    // 4. Resilient when downloadMediaMessage throws
    shouldFailDownload = true;
    await handleMessage(fakeSock, {
        key: { id: 'M_FAIL_DL', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: {
            documentMessage: {
                caption: 'simpan materi ini',
                fileName: 'broken.pdf',
                mimetype: 'application/pdf'
            }
        }
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].text, 'simpan materi ini');
    assert.equal(calls[2].media, null);
});

test('createNikiAssistant wires repos, services (TaskService + ReminderRepository), normalized scheduler ownerJid, and E2E task/material flow', async (t) => {
    const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'niki-flow-'));
    t.after(() => {
        fs.rmSync(tmpStorage, { recursive: true, force: true });
    });

    const state = {
        courses: [{ id: 1, name: 'Algoritma', alias: 'algo' }],
        tasks: [],
        reminders: [],
        pending: [],
        history: [],
        materials: [],
        nextId: 10
    };

    const mockDbPool = {
        async execute(sql, params = []) {
            return this.query(sql, params);
        },
        async query(sql, params = []) {
            const s = sql.trim().toLowerCase();
            if (s.startsWith('insert into assistant_messages')) {
                const id = state.nextId++;
                state.history.push({ id, chat_jid: params[0], role: params[1], message: params[2] });
                return [{ insertId: id }, []];
            }
            if (s.includes('from assistant_messages')) {
                return [state.history.slice(-10), []];
            }
            if (s.includes('from pending_actions') && s.startsWith('select')) {
                const chatJid = params[0];
                const active = state.pending.filter(p => p.chat_jid === chatJid && p.status === 'pending');
                return [active, []];
            }
            if (s.startsWith('insert into pending_actions')) {
                const id = state.nextId++;
                state.pending.push({
                    id,
                    chat_jid: params[0],
                    action_type: params[1],
                    payload: params[2],
                    summary: params[3],
                    status: 'pending',
                    expires_at: params[4]
                });
                return [{ insertId: id }, []];
            }
            if (s.startsWith('update pending_actions')) {
                if (s.includes('where id = ?')) {
                    const [status, id] = params;
                    const row = state.pending.find(p => p.id === id);
                    if (row) row.status = status;
                    return [{ affectedRows: row ? 1 : 0 }, []];
                }
                if (s.includes("status = 'expired'")) {
                    const [chatJid, nowDate] = params;
                    for (const row of state.pending) {
                        if (row.chat_jid === chatJid && row.status === 'pending' && new Date(row.expires_at) <= new Date(nowDate)) {
                            row.status = 'expired';
                        }
                    }
                    return [{ affectedRows: 0 }, []];
                }
                const [chatJid] = params;
                for (const row of state.pending) {
                    if (row.chat_jid === chatJid && row.status === 'pending') {
                        row.status = 'cancelled';
                    }
                }
                return [{ affectedRows: 1 }, []];
            }
            if (s.includes('from courses')) {
                return [state.courses, []];
            }
            if (s.includes('from course_schedules') || s.includes('from schedule_overrides')) {
                return [[], []];
            }
            if (s.startsWith('insert into tasks')) {
                const id = state.nextId++;
                state.tasks.push({
                    id,
                    course_id: params[0],
                    title: params[1],
                    type: params[2],
                    deadline_at: params[3],
                    status: params[4],
                    progress_pct: params[5],
                    notes: params[6]
                });
                return [{ insertId: id }, []];
            }
            if (s.startsWith('delete from tasks')) {
                const idx = state.tasks.findIndex(x => x.id === params[0]);
                if (idx >= 0) state.tasks.splice(idx, 1);
                return [{ affectedRows: idx >= 0 ? 1 : 0 }, []];
            }
            if (s.startsWith('select') && s.includes('from tasks') && s.includes('where id = ?')) {
                return [state.tasks.filter(x => x.id === params[0]), []];
            }
            if (s.startsWith('select') && s.includes('from tasks')) {
                return [state.tasks.filter(x => x.status !== 'selesai'), []];
            }
            if (s.startsWith('insert ignore into reminders') || s.startsWith('insert into reminders')) {
                const rowCount = Math.floor(params.length / 7) || 1;
                const baseId = state.nextId;
                for (let i = 0; i < rowCount; i++) {
                    const offset = i * 7;
                    state.reminders.push({
                        id: state.nextId++,
                        task_id: params[offset],
                        type: params[offset + 1],
                        remind_at: params[offset + 2],
                        expires_at: params[offset + 3],
                        status: params[offset + 4] || 'pending'
                    });
                }
                return [{ insertId: baseId, affectedRows: rowCount }, []];
            }
            if (s.startsWith('update reminders')) {
                return [{ affectedRows: 1 }, []];
            }
            return [[], []];
        }
    };

    const fakeGemini = {
        async generateTurn({ contents }) {
            const lastMsg = JSON.stringify(contents[contents.length - 1]);
            if (lastMsg.includes('buat tugas')) {
                return {
                    functionCalls: [{
                        name: 'create_task',
                        args: { title: 'Makalah Algo', course_id: 1, deadline_at: '2099-12-30 23:59' }
                    }],
                    rawContent: { role: 'model', parts: [{ functionCall: { name: 'create_task', args: { title: 'Makalah Algo', course_id: 1, deadline_at: '2099-12-30 23:59' } } }] }
                };
            }
            if (lastMsg.includes('functionResponse') && lastMsg.includes('Makalah Algo') && !lastMsg.includes('pendingConfirmation')) {
                return { text: 'Tugas Makalah Algo sudah dicatat plus reminder otomatis!', functionCalls: [] };
            }
            if (lastMsg.includes('hapus tugas')) {
                const taskId = state.tasks[0]?.id;
                return {
                    functionCalls: [{
                        name: 'request_delete_task',
                        args: { task_id: taskId, reason: 'tidak jadi' }
                    }],
                    rawContent: { role: 'model', parts: [{ functionCall: { name: 'request_delete_task', args: { task_id: taskId, reason: 'tidak jadi' } } }] }
                };
            }
            if (lastMsg.includes('pendingConfirmation')) {
                return { text: 'Yakin mau hapus Makalah Algo? Balas iya buat lanjut.', functionCalls: [] };
            }
            return { text: 'Oke siap!', functionCalls: [] };
        }
    };

    const { nikiAssistant, nikiScheduler, orchestrator } = createNikiAssistant(
        mockDbPool,
        {
            OWNER_JID: '08123456789',
            STORAGE_DIR: tmpStorage,
            PORTAL_ABSEN_URL: 'https://portal.test/apps',
            GEMINI_API_KEY: 'test-key'
        },
        { geminiClient: fakeGemini }
    );

    // 1. Scheduler ownerJid normalized to @s.whatsapp.net
    assert.equal(nikiScheduler.ownerJid, '628123456789@s.whatsapp.net');
    // 2. TaskService received ReminderRepository
    assert.ok(orchestrator.taskService.reminderRepo);

    // 3. E2E create task -> creates task AND default reminders
    const createReply = await nikiAssistant.handleIncoming(
        {},
        { key: { id: 'MSG_1', remoteJid: '628123456789@s.whatsapp.net', fromMe: false } },
        { chatJid: '628123456789@s.whatsapp.net', text: 'buat tugas Makalah Algo' }
    );
    assert.match(createReply.text, /Makalah Algo/);
    assert.equal(state.tasks.length, 1);
    assert.equal(state.reminders.length, 3);

    // 4. E2E 2-phase delete confirmation
    const reqDelReply = await nikiAssistant.handleIncoming(
        {},
        { key: { id: 'MSG_2', remoteJid: '628123456789@s.whatsapp.net', fromMe: false } },
        { chatJid: '628123456789@s.whatsapp.net', text: 'hapus tugas Makalah Algo' }
    );
    assert.match(reqDelReply.text, /Yakin/);
    assert.equal(state.tasks.length, 1);

    const confirmDelReply = await nikiAssistant.handleIncoming(
        {},
        { key: { id: 'MSG_3', remoteJid: '628123456789@s.whatsapp.net', fromMe: false } },
        { chatJid: '628123456789@s.whatsapp.net', text: 'iya' }
    );
    assert.match(confirmDelReply.text, /dihapus/i);
    assert.equal(state.tasks.length, 0);
});

test('handleMessage accepts owner DM when only ASSISTANT_OWNER_JID is set and OWNER_JID is unset', async (t) => {
    const prevOwner = process.env.OWNER_JID;
    const prevAssistantOwner = process.env.ASSISTANT_OWNER_JID;
    t.after(() => {
        if (prevOwner === undefined) delete process.env.OWNER_JID;
        else process.env.OWNER_JID = prevOwner;
        if (prevAssistantOwner === undefined) delete process.env.ASSISTANT_OWNER_JID;
        else process.env.ASSISTANT_OWNER_JID = prevAssistantOwner;
        setNikiAssistant(null);
    });

    delete process.env.OWNER_JID;
    process.env.ASSISTANT_OWNER_JID = '628123456789';

    const replies = [];
    const fakeSock = {
        async sendMessage(jid, payload, opts) {
            replies.push({ jid, payload, opts });
            return { key: { id: `R${replies.length}` } };
        }
    };

    let nikiCalledWith = null;
    setNikiAssistant({
        async handleIncoming(sock, msg, ctx) {
            nikiCalledWith = ctx;
            return { text: 'Halo owner via fallback!' };
        }
    });

    await handleMessage(fakeSock, {
        key: { id: 'M_FALLBACK', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: { conversation: 'cek jadwal hari ini' }
    });

    assert.equal(nikiCalledWith?.text, 'cek jadwal hari ini');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].payload.text, 'Halo owner via fallback!');
});

test('messageHandler extracts quotedText and isForwarded for Niki owner DM replies and forwards', async (t) => {
    const { extractNikiContext } = require('../../src/handlers/messageHandler');
    const ctx1 = extractNikiContext({
        stanzaId: 'MSG-1',
        isForwarded: true,
        quotedMessage: {
            ephemeralMessage: {
                message: {
                    extendedTextMessage: { text: 'Tolong pelajari edaran LLDIKTI ini ya.' }
                }
            }
        }
    });
    assert.equal(ctx1.quotedStanzaId, 'MSG-1');
    assert.equal(ctx1.quotedText, 'Tolong pelajari edaran LLDIKTI ini ya.');
    assert.equal(ctx1.isForwarded, true);

    const prevOwner = process.env.OWNER_JID;
    t.after(() => {
        if (prevOwner === undefined) delete process.env.OWNER_JID;
        else process.env.OWNER_JID = prevOwner;
        setNikiAssistant(null);
    });
    process.env.OWNER_JID = '628123456789';

    let capturedCtx = null;
    setNikiAssistant({
        async handleIncoming(sock, msg, ctx) {
            capturedCtx = ctx;
            return { text: 'Oke aku jelasin ya' };
        }
    });

    const replies = [];
    const fakeSock = {
        async sendMessage(jid, payload, opts) {
            replies.push({ jid, payload, opts });
            return { key: { id: 'R-QUOTE' } };
        }
    };

    await handleMessage(fakeSock, {
        key: { id: 'M_Q1', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: {
            extendedTextMessage: {
                text: 'ini tuh maksudnya apa nik?',
                contextInfo: {
                    stanzaId: 'ORIG-99',
                    forwardingScore: 2,
                    quotedMessage: {
                        conversation: 'Pengumpulan berkas maksimal Jumat jam 16.00.'
                    }
                }
            }
        }
    });

    assert.equal(capturedCtx?.quotedStanzaId, 'ORIG-99');
    assert.equal(capturedCtx?.quotedText, 'Pengumpulan berkas maksimal Jumat jam 16.00.');
    assert.equal(capturedCtx?.isForwarded, true);
    assert.equal(replies.length, 1);
});

test('messageHandler handles audioMessage voice notes for owner DM', async (t) => {
    const prevOwner = process.env.OWNER_JID;
    t.after(() => {
        if (prevOwner === undefined) delete process.env.OWNER_JID;
        else process.env.OWNER_JID = prevOwner;
        setNikiAssistant(null);
    });
    process.env.OWNER_JID = '628123456789';

    let capturedCtx = null;
    setNikiAssistant({
        async handleIncoming(sock, msg, ctx) {
            capturedCtx = ctx;
            return { text: 'Oke VN kamu udah aku denger ya' };
        }
    });

    const replies = [];
    const fakeSock = {
        async downloadMediaMessage() {
            return Buffer.from('OggS-test-voice-note');
        },
        async sendMessage(jid, payload, opts) {
            replies.push({ jid, payload, opts });
            return { key: { id: 'R-VN' } };
        }
    };

    await handleMessage(fakeSock, {
        key: { id: 'M_VN1', remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
        message: {
            audioMessage: {
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true
            }
        }
    });

    assert.ok(Buffer.isBuffer(capturedCtx?.media?.buffer));
    assert.equal(capturedCtx?.media?.mimeType, 'audio/ogg; codecs=opus');
    assert.equal(replies[0]?.payload?.text, 'Oke VN kamu udah aku denger ya');
});
