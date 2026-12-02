const os = require('node:os');
const pool = require('../config/db');

function formatUptime(totalSec) {
    const s = Math.floor(totalSec);
    const days = Math.floor(s / 86400);
    const hours = Math.floor((s % 86400) / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const parts = [];
    if (days > 0) parts.push(`${days}h`);
    if (hours > 0 || days > 0) parts.push(`${hours}j`);
    parts.push(`${mins}m`);
    return parts.join(' ');
}

function formatMb(bytes) {
    return `${(Number(bytes || 0) / (1024 * 1024)).toFixed(1)} MB`;
}

module.exports = {
    name: 'status',
    aliases: ['!status'],
    async execute(sock, msg, chatJid) {
        let dbStatus = 'disconnected';
        let dbLatencyMs = null;
        try {
            const t0 = Date.now();
            await pool.query('SELECT 1');
            dbLatencyMs = Date.now() - t0;
            dbStatus = `connected (${dbLatencyMs} ms)`;
        } catch (err) {
            dbStatus = `error (${err?.code || err?.message || 'down'})`;
        }

        const mem = process.memoryUsage();
        const totalSysMem = os.totalmem();
        const freeSysMem = os.freemem();
        const usedSysPct = totalSysMem > 0
            ? Math.round(((totalSysMem - freeSysMem) / totalSysMem) * 100)
            : 0;

        const { getNikiAssistant } = require('../handlers/messageHandler');
        const assistant = typeof getNikiAssistant === 'function' ? getNikiAssistant() : null;
        const snapshot = typeof assistant?.getHealthSnapshot === 'function'
            ? await assistant.getHealthSnapshot().catch(() => null)
            : null;

        const lines = [
            '*STATUS NIKI ASSISTANT*',
            '',
            `• *Uptime:* ${formatUptime(process.uptime())}`,
            `• *Node.js:* ${process.version}`,
            `• *RAM Bot (RSS):* ${formatMb(mem.rss)} (Heap: ${formatMb(mem.heapUsed)})`,
            `• *RAM Host:* ${usedSysPct}% terpakai (${formatMb(freeSysMem)} free)`,
            `• *MySQL:* ${dbStatus}`,
            `• *WA Bot:* ${sock?.user?.id ? 'connected' : 'ready'}`
        ];

        if (snapshot) {
            lines.push(
                `• *Pemantau WA Utama:* ${snapshot.primaryWatcherState || 'disabled'} (pending: ${snapshot.primaryPendingCount ?? 0})`,
                `• *Dynamic Skills:* ${snapshot.learnedSkillsCount ?? 0} skill`,
                `• *Akses Tamu/Partner:* ${snapshot.authorizedGuestsCount ?? 0} nomor`,
                `• *Focus Timer Aktif:* ${snapshot.activeFocusTimers ?? 0}`,
                `• *Self-Upgrade Inti:* ${snapshot.selfUpgradeEnabled ? 'enabled' : 'disabled (safe)'}`
            );
        }

        await sock.sendMessage(chatJid, { text: lines.join('\n') }, { quoted: msg });
    }
};
