/**
 * primaryWatcher: Strictly passive (read-only) second Baileys connection
 * for monitoring incoming messages on the owner's primary WhatsApp account.
 * NEVER sends messages or read receipts from the primary WhatsApp socket.
 */

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const { normalizePhone, extractSenderPhones } = require('../utils/ownerGate');

const GROUP_SUBJECT_TTL_MS = 60 * 60 * 1000;

function unwrapPrimaryMessage(message) {
    let current = message;
    while (current) {
        if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
        else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
        else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
        else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
        else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
        else break;
    }
    return current;
}

function extractPrimaryMessageText(message) {
    const inner = unwrapPrimaryMessage(message);
    if (!inner || typeof inner !== 'object') return '';
    return String(
        inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.imageMessage?.caption ||
        inner.videoMessage?.caption ||
        inner.documentMessage?.caption ||
        ''
    ).trim();
}

function formatPairingCode(rawCode) {
    const clean = String(rawCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (clean.length === 8) {
        return `${clean.slice(0, 4)}-${clean.slice(4)}`;
    }
    return clean;
}

function createPrimaryUpsertHandler({
    primaryInboxMonitor,
    botSock = null,
    getBotSock = null,
    resolveGroupSubject = null
} = {}) {
    return async function handlePrimaryUpsert(m) {
        if (!m || m.type !== 'notify') return;
        const incoming = Array.isArray(m.messages) ? m.messages : [];
        const activeBotSock = typeof getBotSock === 'function' ? getBotSock() : botSock;
        const botIds = new Set(
            [normalizePhone(activeBotSock?.user?.id), normalizePhone(activeBotSock?.user?.lid)]
                .filter(Boolean)
        );

        for (const msg of incoming) {
            if (!msg?.key || !msg?.message || msg.key.fromMe) continue;

            const chatJid = msg.key.remoteJid;
            if (!chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@broadcast') || chatJid.endsWith('@newsletter')) {
                continue;
            }

            const isGroup = chatJid.endsWith('@g.us');
            const senderPhones = extractSenderPhones(msg);
            const chatPhone = isGroup ? '' : normalizePhone(chatJid);

            // Prevent feedback loops with Niki's own bot notifications
            if (botIds.size > 0) {
                const fromBotSender = senderPhones.some(p => botIds.has(p));
                const fromBotDm = Boolean(chatPhone && botIds.has(chatPhone));
                if (fromBotSender || fromBotDm) continue;
            }

            const text = extractPrimaryMessageText(msg.message);
            if (!text) continue;

            const senderPhone = senderPhones[0] || '';
            const senderName = String(msg.pushName || senderPhone || 'Seseorang').trim();
            let chatName = senderName;

            if (isGroup && typeof resolveGroupSubject === 'function') {
                const subject = await resolveGroupSubject(chatJid).catch(() => '');
                if (subject) chatName = subject;
            }

            try {
                await primaryInboxMonitor.handlePrimaryMessage({
                    waMessageId: msg.key.id || null,
                    chatJid,
                    chatName,
                    senderName,
                    senderPhone,
                    isGroup,
                    text
                });
            } catch (err) {
                console.error('Primary watcher message error:', err?.message || err);
            }
        }
    };
}

async function startPrimaryWatcher({
    primaryInboxMonitor,
    botSock = null,
    getBotSock = null,
    ownerJid = null,
    env = process.env,
    makeWASocketImpl = makeWASocket,
    useMultiFileAuthStateImpl = useMultiFileAuthState,
    fetchLatestBaileysVersionImpl = fetchLatestBaileysVersion
} = {}) {
    if (!primaryInboxMonitor) {
        throw new Error('primaryInboxMonitor is required for startPrimaryWatcher');
    }

    const authDir = env.PRIMARY_AUTH_DIR || 'auth_info_primary';
    const authMode = String(env.PRIMARY_AUTH_MODE || 'pairing').trim().toLowerCase();
    const pairingPhone = normalizePhone(env.PRIMARY_PAIRING_PHONE || ownerJid || env.OWNER_JID || env.ASSISTANT_OWNER_JID || '');
    const groupSubjectCache = new Map();

    let activePrimarySock = null;
    let stopped = false;

    const resolveGroupSubject = async (groupJid) => {
        const cached = groupSubjectCache.get(groupJid);
        if (cached && Date.now() - cached.fetchedAt < GROUP_SUBJECT_TTL_MS) {
            return cached.subject;
        }
        if (!activePrimarySock || typeof activePrimarySock.groupMetadata !== 'function') {
            return '';
        }
        try {
            const meta = await activePrimarySock.groupMetadata(groupJid);
            const subject = String(meta?.subject || '').trim();
            if (subject) {
                groupSubjectCache.set(groupJid, { subject, fetchedAt: Date.now() });
            }
            return subject;
        } catch {
            return '';
        }
    };

    const notifyOwnerViaBot = async (text) => {
        const bSock = typeof getBotSock === 'function' ? getBotSock() : botSock;
        if (bSock && typeof bSock.sendMessage === 'function' && ownerJid) {
            await bSock.sendMessage(ownerJid, { text }).catch(() => {});
        }
    };

    const connectPrimary = async () => {
        if (stopped) return null;
        primaryInboxMonitor.setConnectionState('connecting');

        const { state, saveCreds } = await useMultiFileAuthStateImpl(authDir);
        let version;
        try {
            ({ version } = await fetchLatestBaileysVersionImpl());
        } catch {
            // Fall back to bundled Baileys WA Web version
        }

        const primarySock = makeWASocketImpl({
            auth: state,
            version,
            logger: pino({ level: 'silent' }),
            browser: ['Niki-Inbox-Monitor', 'Chrome', '1.0.0'],
            markOnlineOnConnect: false,
            syncFullHistory: false
        });
        activePrimarySock = primarySock;

        let pairingRequested = false;
        let pairingTimer = null;

        const clearPairingTimer = () => {
            if (pairingTimer) {
                clearTimeout(pairingTimer);
                pairingTimer = null;
            }
        };

        primarySock.ev.on('creds.update', saveCreds);

        primarySock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect, qr } = update || {};

            if (!state.creds?.registered && authMode === 'pairing' && pairingPhone && !pairingRequested && (connection === 'connecting' || qr)) {
                pairingRequested = true;
                primaryInboxMonitor.setConnectionState('pairing');
                pairingTimer = setTimeout(async () => {
                    if (stopped || state.creds?.registered || typeof primarySock.requestPairingCode !== 'function') {
                        return;
                    }
                    try {
                        const rawCode = await primarySock.requestPairingCode(pairingPhone);
                        const formatted = formatPairingCode(rawCode);
                        console.log(`\n🔐 [Primary WA Watcher] KODE PAIRING: ${formatted} (Nomor: ${pairingPhone})\n`);
                        await notifyOwnerViaBot(
                            `Kode pairing buat sambungin WA utama kamu ke pemantau pasif Niki: ${formatted}\n\nBuka WhatsApp utama -> Perangkat Tertaut -> Tautkan Perangkat -> Tautkan dengan nomor telepon, lalu masukin kode di atas ya.`
                        );
                    } catch (err) {
                        console.warn('⚠️ Gagal meminta kode pairing WA utama, fallback ke QR:', err?.message || err);
                        if (qr) qrcode.generate(qr, { small: true });
                    }
                }, 2500);
                if (pairingTimer.unref) pairingTimer.unref();
            } else if (qr && (!pairingPhone || authMode !== 'pairing')) {
                primaryInboxMonitor.setConnectionState('pairing');
                console.log('\n📲 [Primary WA Watcher] SCAN QR DENGAN WA UTAMA KAMU:\n');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'open') {
                clearPairingTimer();
                primaryInboxMonitor.setConnectionState('connected');
                console.log('✅ Primary WhatsApp Passive Watcher Connected (read-only)');
            } else if (connection === 'close') {
                clearPairingTimer();
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const loggedOut = statusCode === DisconnectReason.loggedOut;
                if (loggedOut) {
                    primaryInboxMonitor.setConnectionState('logged_out');
                    console.warn('⛔ Primary WA Watcher logged out. Hapus folder auth_info_primary jika ingin tautkan ulang.');
                    void notifyOwnerViaBot(
                        'Koneksi pemantau pasif WA utamamu terputus (logged out). Kalau mau disambungin lagi, hapus folder auth_info_primary di VPS lalu restart Niki ya.'
                    );
                } else if (!stopped) {
                    primaryInboxMonitor.setConnectionState('disconnected');
                    const retryTimer = setTimeout(() => {
                        connectPrimary().catch(err => console.error('Primary watcher reconnect error:', err));
                    }, 5000);
                    if (retryTimer.unref) retryTimer.unref();
                }
            }
        });

        const upsertHandler = createPrimaryUpsertHandler({
            primaryInboxMonitor,
            botSock,
            getBotSock,
            resolveGroupSubject
        });
        primarySock.ev.on('messages.upsert', upsertHandler);

        return primarySock;
    };

    await connectPrimary();

    return {
        stop() {
            stopped = true;
            primaryInboxMonitor.setConnectionState('disabled');
        },
        getSocket() {
            return activePrimarySock;
        }
    };
}

module.exports = {
    startPrimaryWatcher,
    createPrimaryUpsertHandler,
    extractPrimaryMessageText,
    formatPairingCode
};
