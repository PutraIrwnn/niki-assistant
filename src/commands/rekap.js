module.exports = {
    name: 'rekap',
    aliases: ['!rekap'],
    async execute(sock, msg, chatJid) {
        const { getNikiAssistant } = require('../handlers/messageHandler');
        const assistant = typeof getNikiAssistant === 'function' ? getNikiAssistant() : null;
        if (typeof assistant?.generateWeeklyRecapImage !== 'function') {
            await sock.sendMessage(chatJid, { text: '⚠️ Layanan rekap mingguan belum siap.' }, { quoted: msg });
            return;
        }

        try {
            const { pngBuffer, caption } = await assistant.generateWeeklyRecapImage();
            await sock.sendMessage(chatJid, { image: pngBuffer, caption }, { quoted: msg });
        } catch (err) {
            await sock.sendMessage(chatJid, { text: `❌ Gagal membuat rekap mingguan: ${err?.message || 'Unknown error'}` }, { quoted: msg });
        }
    }
};
