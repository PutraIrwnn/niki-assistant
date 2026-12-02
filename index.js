require('dotenv').config();

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const pool = require('./src/config/db');
const { handleMessage, totalCommands, setNikiAssistant } = require('./src/handlers/messageHandler');
const { createNikiAssistant } = require('./src/assistant/NikiBootstrap');
const { startPrimaryWatcher } = require('./src/assistant/watcher/primaryWatcher');

let enginesInitialized = false;
let nikiScheduler = null;
let primaryInboxMonitor = null;
let focusTimerService = null;
let primaryWatcherStarted = false;
let currentBotSock = null;
let hasClearedTerminal = false;

async function initAssistant() {
    if (enginesInitialized) return;
    enginesInitialized = true;

    const {
        nikiAssistant,
        nikiScheduler: scheduler,
        primaryInboxMonitor: inboxMonitor,
        focusTimerService: focusTimer
    } = createNikiAssistant(pool, process.env);
    nikiScheduler = scheduler;
    primaryInboxMonitor = inboxMonitor;
    focusTimerService = focusTimer;
    setNikiAssistant(nikiAssistant);
}

async function connectToWhatsApp() {
    if (!hasClearedTerminal) {
        console.clear();
        hasClearedTerminal = true;
    }

    await initAssistant();
    console.log('🔄 Menghubungkan ke WhatsApp...');

    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');

    let version;
    try {
        ({ version } = await fetchLatestBaileysVersion());
    } catch (err) {
        console.warn('⚠️ Gagal mengambil versi WA terbaru, memakai default Baileys:', err.message);
    }

    const sock = makeWASocket({
        auth: state,
        version,
        logger: pino({ level: 'silent' }),
        browser: ['Niki-Assistant', 'MacOS', '1.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('\n=============================================');
            console.log('📲 SCAN QR CODE INI DI WHATSAPP KAMU');
            console.log('=============================================\n');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            currentBotSock = null;
            if (nikiScheduler) {
                nikiScheduler.setSocket(null);
            }
            if (primaryInboxMonitor) {
                primaryInboxMonitor.setBotSocket(null);
            }
            if (focusTimerService) {
                focusTimerService.setBotSocket(null);
            }
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('\n❌ Koneksi terputus! Alasan:', lastDisconnect?.error?.message || 'Unknown error');

            if (shouldReconnect) {
                console.log('🔄 Mencoba menghubungkan kembali dalam 3 detik...\n');
                setTimeout(() => {
                    connectToWhatsApp().catch(err => console.error('Reconnect error:', err));
                }, 3000);
            } else {
                console.log('⛔ Anda telah Log Out dari WhatsApp. Hapus folder "auth_info_baileys" dan jalankan ulang untuk scan QR baru.\n');
            }
        } else if (connection === 'open') {
            currentBotSock = sock;
            if (nikiScheduler) {
                nikiScheduler.setSocket(sock);
                nikiScheduler.start();
            }
            if (primaryInboxMonitor) {
                primaryInboxMonitor.setBotSocket(sock);
                if (process.env.ENABLE_PRIMARY_WATCHER === 'true' && !primaryWatcherStarted) {
                    primaryWatcherStarted = true;
                    startPrimaryWatcher({
                        primaryInboxMonitor,
                        getBotSock: () => currentBotSock,
                        ownerJid: nikiScheduler?.ownerJid,
                        env: process.env
                    }).catch((err) => {
                        primaryWatcherStarted = false;
                        console.error('Primary watcher startup error:', err);
                    });
                }
            }
            if (focusTimerService) {
                focusTimerService.setBotSocket(sock);
            }

            const cyan = '\x1b[36m';
            const green = '\x1b[32m';
            const reset = '\x1b[0m';
            const yellow = '\x1b[33m';

            console.log('');
            console.log(`${cyan}╔════════════════════════════════════════════╗${reset}`);
            console.log(`${cyan}║${reset}        ${yellow}🤖 NIKI ASSISTANT INITIALIZED${reset}       ${cyan}║${reset}`);
            console.log(`${cyan}╠════════════════════════════════════════════╣${reset}`);
            console.log(`${cyan}║${reset} ${green}✅${reset} ${totalCommands} Utility Commands Loaded               ${cyan}║${reset}`);
            console.log(`${cyan}║${reset} ${green}✅${reset} MySQL Database Connected                 ${cyan}║${reset}`);
            console.log(`${cyan}║${reset} ${green}✅${reset} Niki Personal Assistant Active           ${cyan}║${reset}`);
            console.log(`${cyan}║${reset} ${green}✅${reset} WhatsApp Socket Connected                ${cyan}║${reset}`);
            console.log(`${cyan}╚════════════════════════════════════════════╝${reset}`);
            console.log(`\n${yellow}📡 Memantau chat secara real-time...${reset}\n`);
        }
    });

    const chatQueues = new Map();
    const enqueueByChat = (chatJid, fn) => {
        const key = chatJid || '__default__';
        const prev = chatQueues.get(key) || Promise.resolve();
        const current = prev.catch(() => {}).then(fn);
        const tail = current.catch((err) => {
            console.error(`Error processing queued message for ${key}:`, err);
        }).finally(() => {
            if (chatQueues.get(key) === tail) {
                chatQueues.delete(key);
            }
        });
        chatQueues.set(key, tail);
        return current;
    };

    sock.ev.on('messages.upsert', (m) => {
        const incoming = Array.isArray(m?.messages) ? m.messages : [];
        for (const msg of incoming) {
            if (!msg || !msg.key) continue;
            const chatJid = msg.key.remoteJid;
            if (!chatJid || chatJid === 'status@broadcast' || chatJid.endsWith('@broadcast') || chatJid.endsWith('@newsletter')) {
                continue;
            }
            enqueueByChat(chatJid, async () => {
                if (!msg.key.fromMe) {
                    await sock.readMessages([msg.key]);
                }
                await handleMessage(sock, msg);
            }).catch((err) => {
                console.error('Error handling incoming message:', err);
            });
        }
    });
}

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason);
});

process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception:', error);
});

connectToWhatsApp();
