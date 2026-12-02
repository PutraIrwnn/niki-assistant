/**
 * primaryWatcher: Strictly passive (read-only) second Baileys connection
 * for monitoring incoming messages on the owner's primary WhatsApp account.
 * NEVER sends messages or read receipts from the primary WhatsApp socket.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const { normalizePhone, extractSenderPhones } = require('../utils/ownerGate');

const GROUP_SUBJECT_TTL_MS = 60 * 60 * 1000;
const MAX_PAIRING_ATTEMPTS = 2;

function isCredsPaired(creds) {
    return Boolean(creds && (creds.registered === true || (creds.me?.id && creds.account)));
}

async function cleanUnregisteredAuthDir(authDir) {
    try {
        const credsPath = path.join(authDir, 'creds.json');
        const raw = await fs.readFile(credsPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && !isCredsPaired(parsed)) {
            await fs.rm(authDir, { recursive: true, force: true });
        }
    } catch {
        // Ignore when authDir/creds.json does not exist yet
    }
}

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
    let pairingAttempts = 0;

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

        await cleanUnregisteredAuthDir(authDir);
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
            browser: Browsers.ubuntu('Chrome'),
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
            const alreadyPaired = isCredsPaired(state.creds);

            if (!alreadyPaired && authMode === 'pairing' && pairingPhone && qr && !pairingRequested) {
                pairingRequested = true;
                pairingAttempts += 1;
                if (pairingAttempts > MAX_PAIRING_ATTEMPTS) {
                    primaryInboxMonitor.setConnectionState('pairing_failed');
                    console.warn('⚠️ Pairing kode WA utama gagal/timeout. Gunakan QR di Termius: node scripts/pair-primary.js');
                    void notifyOwnerViaBot(
                        'Kode pairing otomatis belum berhasil (sering diblokir WA kalau dari IP cloud). Cara paling gampang & pasti tembus: buka Termius, masuk ke ~/niki-assistant lalu jalankan `node scripts/pair-primary.js` buat scan QR pakai WA utama kamu, abis itu `pm2 restart niki` ya.'
                    );
                    return;
                }

                primaryInboxMonitor.setConnectionState('pairing');
                pairingTimer = setTimeout(async () => {
                    if (stopped || isCredsPaired(state.creds) || typeof primarySock.requestPairingCode !== 'function') {
                        return;
                    }
                    try {
                        const rawCode = await primarySock.requestPairingCode(pairingPhone);
                        const formatted = formatPairingCode(rawCode);
                        console.log(`\n🔐 [Primary WA Watcher] KODE PAIRING (${pairingAttempts}/${MAX_PAIRING_ATTEMPTS}): ${formatted} (Nomor: ${pairingPhone})\n`);
                        await notifyOwnerViaBot(
                            `Kode pairing buat sambungin WA utama kamu ke pemantau pasif Niki: ${formatted}\n\nBuka WhatsApp utama -> Perangkat Tertaut -> Tautkan Perangkat -> Tautkan dengan nomor telepon, lalu masukin kode di atas ya.\n(Kalau gagal dari HP, buka Termius lalu jalankan: node scripts/pair-primary.js untuk scan QR langsung.)`
                        );
                    } catch (err) {
                        console.warn('⚠️ Gagal meminta kode pairing WA utama, fallback ke QR:', err?.message || err);
                        qrcode.generate(qr, { small: true });
                    }
                }, 500);
                if (pairingTimer.unref) pairingTimer.unref();
            } else if (!alreadyPaired && qr && (!pairingPhone || authMode !== 'pairing')) {
                primaryInboxMonitor.setConnectionState('pairing');
                console.log('\n📲 [Primary WA Watcher] SCAN QR DENGAN WA UTAMA KAMU:\n');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'open') {
                clearPairingTimer();
                pairingAttempts = 0;
                if (state.creds && state.creds.registered !== true) {
                    state.creds.registered = true;
                    Promise.resolve(saveCreds()).catch(() => {});
                }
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
                        'Koneksi pemantau pasif WA utamamu terputus (logged out). Kalau mau disambungin lagi, jalankan `node scripts/pair-primary.js --reset` di Termius lalu `pm2 restart niki` ya.'
                    );
                } else if (!stopped) {
                    if (!isCredsPaired(state.creds) && authMode === 'pairing' && pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
                        primaryInboxMonitor.setConnectionState('pairing_failed');
                        return;
                    }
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
    formatPairingCode,
    isCredsPaired,
    cleanUnregisteredAuthDir
};
