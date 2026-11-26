module.exports = {
    name: 'info',
    aliases: ['!info'],
    async execute(sock, msg, chatJid) {
        const infoText = `*NIKI PERSONAL ASSISTANT*

Asisten WhatsApp pribadi berbasis Baileys + Gemini AI + MariaDB/MySQL.

*Fitur Utama:*
• Asisten pribadi (jadwal kuliah, deadline tugas, presensi, pengingat pribadi, memori jangka panjang, pencatatan pengeluaran, vault materi PDF/gambar, voice note)
• Update cuaca Karawang otomatis pagi, siang, sore
• Pembuat stiker (\`!s\`), downloader (\`!tt\`, \`!ytmp3\`, \`!ytmp4\`), AI & info terkini

Ketik *!menu* untuk melihat daftar perintah utilitas.`;

        await sock.sendMessage(chatJid, { text: infoText }, { quoted: msg });
    }
};
