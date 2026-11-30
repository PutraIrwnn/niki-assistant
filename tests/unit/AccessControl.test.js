const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('path');

const AccessControlService = require('../../src/assistant/services/AccessControlService');
const NikiOrchestrator = require('../../src/assistant/NikiOrchestrator');
const { handleMessage, setNikiAssistant } = require('../../src/handlers/messageHandler');

test('AccessControlService grants, persists, resolves DM/@lid group, and revokes guest access', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-acl-'));
    const aclFile = path.join(tmpDir, 'access_list.json');
    try {
        const acl = new AccessControlService({ filePath: aclFile });
        await assert.rejects(() => acl.grantAccess({ phone: '123' }), /tidak valid/i);

        const granted = await acl.grantAccess({
            phone: '085611112222',
            name: 'Sayang',
            canViewSchedule: true
        });
        assert.equal(granted.ok, true);
        assert.equal(granted.user.phone, '6285611112222');
        assert.equal(granted.user.canViewSchedule, true);

        // Reload in a fresh instance to verify persistence
        const acl2 = new AccessControlService({ filePath: aclFile });
        const dmGuest = await acl2.resolveGuestForMessage({
            key: { remoteJid: '6285611112222@s.whatsapp.net', fromMe: false }
        });
        assert.equal(dmGuest?.name, 'Sayang');

        const groupLidGuest = await acl2.resolveGuestForMessage({
            key: {
                remoteJid: '1203630099@g.us',
                participant: '99887766@lid',
                participantAlt: '6285611112222@s.whatsapp.net',
                fromMe: false
            }
        });
        assert.equal(groupLidGuest?.phone, '6285611112222');

        const stranger = await acl2.resolveGuestForMessage({
            key: { remoteJid: '628999888777@s.whatsapp.net', fromMe: false }
        });
        assert.equal(stranger, null);

        const revoked = await acl2.revokeAccess({ name: 'sayang' });
        assert.equal(revoked.ok, true);
        assert.equal((await acl2.listUsers()).length, 0);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('NikiOrchestrator grants access for owner and strictly isolates guest tools & owner data', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-acl-orch-'));
    const acl = new AccessControlService({ filePath: path.join(tmpDir, 'access_list.json') });

    try {
        let vaultSaveCalled = false;
        const capturedTurns = [];
        let round = 0;

        const orch = new NikiOrchestrator({
            geminiClient: {
                async generateTurn({ systemInstruction, tools }) {
                    round++;
                    capturedTurns.push({
                        systemInstruction,
                        toolNames: tools[0].functionDeclarations.map(d => d.name)
                    });
                    if (round === 1) {
                        return {
                            functionCalls: [{
                                name: 'grant_user_access',
                                args: { phone: '085611112222', name: 'Ayang', can_view_schedule: false }
                            }],
                            rawContent: { role: 'model', parts: [] }
                        };
                    }
                    if (round === 2) {
                        return { text: 'Udah aku kasih akses ke Ayang ya!', functionCalls: [] };
                    }
                    if (round === 3) {
                        // Guest tries to call an owner-only tool directly -> must be blocked server-side!
                        return {
                            functionCalls: [
                                { name: 'log_expense', args: { amount: 50000, description: 'kopi' } },
                                { name: 'get_weather', args: { city: 'Bandung' } }
                            ],
                            rawContent: { role: 'model', parts: [] }
                        };
                    }
                    return { text: 'Cuaca Bandung lagi sejuk nih!', functionCalls: [] };
                }
            },
            pendingRepo: { async findActive() { return null; } },
            historyRepo: { async listRecent() { return []; }, async append() {} },
            courseService: { async getEffectiveScheduleForDate() { return [{ name: 'Matkul Rahasia' }]; } },
            taskService: { async getUpcomingTasks() { return [{ id: 1, title: 'Tugas Privat Owner' }]; } },
            noteService: {},
            attendanceService: {},
            materialVaultService: {
                canAiRead: () => false,
                async saveMaterial() { vaultSaveCalled = true; }
            },
            memoryService: { async getPromptSummary() { return [{ key: 'rahasia', value: 'PIN ATM 1234' }]; } },
            weatherService: { async getForecast(_n, opts) { return { ok: true, city: opts?.city || 'Karawang' }; } },
            accessControlService: acl
        });

        // 1. Owner grants access
        const ownerRes = await orch.handleUserTurn({
            chatJid: '628123456789@s.whatsapp.net',
            text: 'nik kasih akses ke pacarku 085611112222 namanya Ayang'
        });
        assert.match(ownerRes.text, /Ayang/);
        assert.equal((await acl.listUsers()).length, 1);

        // 2. Guest turn (without schedule permission)
        const guest = (await acl.listUsers())[0];
        const guestRes = await orch.handleUserTurn({
            chatJid: '6285611112222@s.whatsapp.net',
            text: 'cuaca bandung gimana nik?',
            senderRole: 'guest',
            guestProfile: guest
        });
        assert.match(guestRes.text, /Bandung/);

        const guestTurn = capturedTurns[2];
        assert.deepEqual(
            guestTurn.toolNames.sort(),
            ['fetch_webpage_info', 'get_weather', 'run_utility_command', 'web_search']
        );
        assert.equal(guestTurn.systemInstruction.includes('Tugas Privat Owner'), false);
        assert.equal(guestTurn.systemInstruction.includes('PIN ATM'), false);
        assert.equal(guestTurn.systemInstruction.includes('Matkul Rahasia'), false);

        // 3. Guest unsupported file must NOT save to owner's material vault
        const docRes = await orch.handleUserTurn({
            chatJid: '6285611112222@s.whatsapp.net',
            text: 'rangkumin docx ini',
            media: { buffer: Buffer.from('abc'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', fileName: 'a.docx' },
            senderRole: 'guest',
            guestProfile: guest
        });
        assert.equal(vaultSaveCalled, false);
        assert.match(docRes.text, /PDF, gambar, atau voice note/i);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});

test('messageHandler routes whitelisted guest DM and triggered group messages while ignoring strangers', async () => {
    const prevOwner = process.env.OWNER_JID;
    process.env.OWNER_JID = '628123456789';

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-acl-mh-'));
    const acl = new AccessControlService({ filePath: path.join(tmpDir, 'access_list.json') });
    await acl.grantAccess({ phone: '085611112222', name: 'Sayang' });

    const calls = [];
    const sent = [];
    const sock = {
        user: { id: '628555000111@s.whatsapp.net' },
        async sendMessage(jid, content) { sent.push({ jid, content }); },
        async sendPresenceUpdate() {}
    };

    setNikiAssistant({
        async resolveGuest(msg) { return acl.resolveGuestForMessage(msg); },
        async handleIncoming(_sock, _msg, ctx) {
            calls.push({ senderRole: ctx.senderRole, guestName: ctx.guestProfile?.name, text: ctx.text });
            return { text: `Halo ${ctx.guestProfile?.name || 'owner'}!` };
        }
    });

    try {
        // Guest DM -> handled as guest
        await handleMessage(sock, {
            key: { remoteJid: '6285611112222@s.whatsapp.net', id: 'M1', fromMe: false },
            message: { conversation: 'hai niki' }
        });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].senderRole, 'guest');
        assert.equal(calls[0].guestName, 'Sayang');

        // Guest casual group chat without trigger -> ignored
        await handleMessage(sock, {
            key: { remoteJid: '1203630001@g.us', participant: '6285611112222@s.whatsapp.net', id: 'M2', fromMe: false },
            message: { conversation: 'lagi dimana?' }
        });
        assert.equal(calls.length, 1);

        // Guest calling "nik" in group -> handled as guest
        await handleMessage(sock, {
            key: { remoteJid: '1203630001@g.us', participant: '6285611112222@s.whatsapp.net', id: 'M3', fromMe: false },
            message: { conversation: 'nik bikinin stiker dong' }
        });
        assert.equal(calls.length, 2);
        assert.equal(calls[1].senderRole, 'guest');

        // Un-whitelisted stranger DM -> ignored
        await handleMessage(sock, {
            key: { remoteJid: '628999999999@s.whatsapp.net', id: 'M4', fromMe: false },
            message: { conversation: 'halo nik' }
        });
        assert.equal(calls.length, 2);
        assert.equal(sent.length, 2);
    } finally {
        setNikiAssistant(null);
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (prevOwner === undefined) delete process.env.OWNER_JID;
        else process.env.OWNER_JID = prevOwner;
    }
});
