const test = require('node:test');
const assert = require('node:assert/strict');

const {
    isOwnerGroupMessage,
    isOwnerMessage,
    isGroupNikiTrigger
} = require('../../src/assistant/utils/ownerGate');
const { handleMessage, setNikiAssistant } = require('../../src/handlers/messageHandler');
const NikiOrchestrator = require('../../src/assistant/NikiOrchestrator');

test('ownerGate detects owner in group chats (including @lid + participantAlt) and validates group triggers', () => {
    const ownerEnv = '08123456789';

    assert.equal(isOwnerGroupMessage({
        key: { remoteJid: '1203630001@g.us', participant: '628123456789@s.whatsapp.net', fromMe: false }
    }, ownerEnv), true);

    assert.equal(isOwnerGroupMessage({
        key: { remoteJid: '1203630001@g.us', participant: '999888777@lid', participantAlt: '628123456789@s.whatsapp.net', fromMe: false }
    }, ownerEnv), true);

    assert.equal(isOwnerGroupMessage({
        key: { remoteJid: '1203630001@g.us', participant: '628999999999@s.whatsapp.net', fromMe: false }
    }, ownerEnv), false);

    assert.equal(isOwnerMessage({
        key: { remoteJid: '1203630001@g.us', participant: '628123456789@s.whatsapp.net', fromMe: false }
    }, ownerEnv), true);

    const botUser = { id: '628555000111:12@s.whatsapp.net', lid: '11223344@lid' };
    assert.equal(isGroupNikiTrigger({ text: 'nik tolong bikin ini jadi stiker', botUser }), true);
    assert.equal(isGroupNikiTrigger({ text: 'Niki cek jadwal dong', botUser }), true);
    assert.equal(isGroupNikiTrigger({ text: 'wkwk gas lah nanti sore', botUser }), false);
    assert.equal(isGroupNikiTrigger({
        text: 'bikin stiker dong',
        contextInfo: { mentionedJid: ['628555000111@s.whatsapp.net'] },
        botUser
    }), true);
    assert.equal(isGroupNikiTrigger({
        text: 'iya bener',
        contextInfo: { participant: '11223344@lid', quotedMessage: { conversation: 'Mau aku simpan?' } },
        botUser
    }), true);
});

test('messageHandler lets owner talk to Niki in groups when triggered, ignores non-owners for Niki, keeps ! commands public, and supports run_utility_command', async () => {
    const prevOwner = process.env.OWNER_JID;
    process.env.OWNER_JID = '628123456789';

    const sent = [];
    const sock = {
        user: { id: '628555000111:1@s.whatsapp.net' },
        async sendMessage(jid, content) {
            sent.push({ jid, content });
        },
        async sendPresenceUpdate() {}
    };

    const orch = new NikiOrchestrator({
        geminiClient: {
            async generateTurn({ contents }) {
                const lastPart = contents[contents.length - 1].parts[0];
                if (lastPart.functionResponse) {
                    assert.equal(lastPart.functionResponse.response.ok, true);
                    assert.equal(lastPart.functionResponse.response.executedCommand, 'ping');
                    return { text: '__SILENT__', functionCalls: [] };
                }
                return {
                    functionCalls: [{ name: 'run_utility_command', args: { command: '!ping' } }],
                    rawContent: { role: 'model', parts: [] }
                };
            }
        },
        pendingRepo: { async findActive() { return null; } },
        historyRepo: { async listRecent() { return []; }, async append() {} },
        courseService: { async getEffectiveScheduleForDate() { return []; } },
        taskService: { async getUpcomingTasks() { return []; } },
        noteService: {},
        attendanceService: {},
        materialVaultService: {}
    });

    setNikiAssistant({
        async hasActivePending(jid) { return orch.hasActivePending(jid); },
        async handleIncoming(_sock, msg, ctx) {
            return orch.handleUserTurn({
                chatJid: ctx.chatJid,
                text: ctx.text,
                isGroup: ctx.isGroup,
                mediaSummary: ctx.mediaSummary,
                runUtilityCommand: ctx.runUtilityCommand,
                waMessageId: msg.key.id
            });
        }
    });

    try {
        // 1. Non-owner calling "nik" in group -> ignored
        await handleMessage(sock, {
            key: { remoteJid: '1203630001@g.us', participant: '628999999999@s.whatsapp.net', id: 'G1', fromMe: false },
            message: { conversation: 'nik halo ping dong' }
        });
        assert.equal(sent.length, 0);

        // 2. Owner casual chat in group without calling nik -> ignored
        await handleMessage(sock, {
            key: { remoteJid: '1203630001@g.us', participant: '628123456789@s.whatsapp.net', id: 'G2', fromMe: false },
            message: { conversation: 'nanti kumpul jam berapa bro' }
        });
        assert.equal(sent.length, 0);

        // 3. Non-owner using !ping in group -> still allowed!
        await handleMessage(sock, {
            key: { remoteJid: '1203630001@g.us', participant: '628999999999@s.whatsapp.net', id: 'G3', fromMe: false },
            message: { conversation: '!ping' }
        });
        assert.equal(sent.length, 1);
        assert.equal(sent[0].content.text, 'pong!');

        // 4. Owner calling "nik" in group -> triggers Niki -> runs !ping via run_utility_command without duplicate text
        await handleMessage(sock, {
            key: { remoteJid: '1203630001@g.us', participant: '628123456789@s.whatsapp.net', id: 'G4', fromMe: false },
            message: { conversation: 'nik tolong ping dong' }
        });
        assert.equal(sent.length, 2);
        assert.equal(sent[1].content.text, 'pong!');
    } finally {
        setNikiAssistant(null);
        if (prevOwner === undefined) delete process.env.OWNER_JID;
        else process.env.OWNER_JID = prevOwner;
    }
});

test('messageHandler sends fallback reply when Niki Assistant throws 503 error', async () => {
    const prevOwner = process.env.OWNER_JID;
    process.env.OWNER_JID = '628123456789';

    const sent = [];
    const sock = {
        async sendMessage(jid, content) {
            sent.push({ jid, content });
        },
        async sendPresenceUpdate() {}
    };

    setNikiAssistant({
        async handleIncoming() {
            const err = new Error('This model is currently experiencing high demand');
            err.status = 503;
            throw err;
        }
    });

    try {
        await handleMessage(sock, {
            key: { remoteJid: '628123456789@s.whatsapp.net', id: 'ERR1', fromMe: false },
            message: { conversation: 'halo nik' }
        });
        assert.equal(sent.length, 1);
        assert.match(sent[0].content.text, /server AI lagi agak penuh/i);
    } finally {
        setNikiAssistant(null);
        if (prevOwner === undefined) delete process.env.OWNER_JID;
        else process.env.OWNER_JID = prevOwner;
    }
});
