#!/usr/bin/env node
/**
 * Interactive helper to link the owner's primary WhatsApp account via QR (default)
 * or pairing code (--pairing) cleanly in Termius, saving session to auth_info_primary/.
 */

require('dotenv').config();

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
const { normalizePhone } = require('../src/assistant/utils/ownerGate');
const { formatPairingCode, isCredsPaired } = require('../src/assistant/watcher/primaryWatcher');

const authDir = process.env.PRIMARY_AUTH_DIR || 'auth_info_primary';
const usePairing = process.argv.includes('--pairing');
const forceReset = process.argv.includes('--reset');
const pairingPhone = normalizePhone(process.env.PRIMARY_PAIRING_PHONE || process.env.OWNER_JID || process.env.ASSISTANT_OWNER_JID || '');

async function prepareAuthDir() {
    if (forceReset) {
        await fs.rm(authDir, { recursive: true, force: true });
        return;
    }
    try {
        const raw = await fs.readFile(path.join(authDir, 'creds.json'), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && !isCredsPaired(parsed)) {
            await fs.rm(authDir, { recursive: true, force: true });
        }
    } catch {
        // No existing creds.json
    }
}

async function main() {
    await prepareAuthDir();
    console.log('🔄 Menyiapkan sesi tautan WA Utama...');

    let done = false;

    const connectOnce = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(authDir);
        let version;
        try {
            ({ version } = await fetchLatestBaileysVersion());
        } catch {
            // Use default Baileys version
        }

        const sock = makeWASocket({
            auth: state,
            version,
            logger: pino({ level: 'silent' }),
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false
        });

        let pairingRequested = false;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update || {};

            if (qr) {
                if (usePairing && pairingPhone && !state.creds?.registered && !pairingRequested) {
                    pairingRequested = true;
                    setTimeout(async () => {
                        try {
                            const code = await sock.requestPairingCode(pairingPhone);
                            console.log(`\n🔐 KODE PAIRING WA UTAMA: ${formatPairingCode(code)} (Nomor: ${pairingPhone})`);
                            console.log('Buka WA Utama -> Perangkat Tertaut -> Tautkan Perangkat -> Tautkan dengan nomor telepon.\n');
                        } catch (err) {
                            console.warn('⚠️ Gagal minta kode pairing, tampilkan QR:', err?.message || err);
                            qrcode.generate(qr, { small: true });
                        }
                    }, 500);
                } else {
                    console.clear();
                    console.log('\n📲 SCAN QR CODE INI PAKAI WHATSAPP UTAMA KAMU');
                    console.log('   (Buka WA -> Titik 3 -> Perangkat Tertaut -> Tautkan Perangkat)\n');
                    qrcode.generate(qr, { small: true });
                }
            }

            if (connection === 'open') {
                if (done) return;
                done = true;
                if (state.creds) {
                    state.creds.registered = true;
                    await Promise.resolve(saveCreds()).catch(() => {});
                }
                console.log('\n✅ WA Utama berhasil ditautkan ke', authDir);
                console.log('👉 Sekarang jalankan: pm2 restart niki\n');
                setTimeout(() => {
                    try { sock.end(undefined); } catch {}
                    process.exit(0);
                }, 1500);
            } else if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                if (done) return;
                if (statusCode === DisconnectReason.loggedOut) {
                    console.error('❌ Tautan ditolak / logged out. Jalankan ulang: node scripts/pair-primary.js --reset');
                    process.exit(1);
                }
                console.log('🔄 Menyambung ulang setelah handshake...');
                setTimeout(() => {
                    connectOnce().catch((err) => {
                        console.error('❌ Gagal reconnect:', err);
                        process.exit(1);
                    });
                }, 1500);
            }
        });
    };

    await connectOnce();
}

main().catch((err) => {
    console.error('❌ Error pairing WA Utama:', err);
    process.exit(1);
});
