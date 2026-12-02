module.exports = {
    name: 'menu',
    aliases: ['!menu'],
    async execute(sock, msg, chatJid) {
        const menuText = `*MENU NIKI ASSISTANT*

Chat langsung (DM owner tanpa tanda !) untuk ngobrol dengan Niki: jadwal kuliah, tugas, pengingat pribadi, catatan pengeluaran, cuaca, rangkum PDF/gambar, & voice note.

*AI & Media*
• \`!ai [pertanyaan]\`
• \`!imagine [deskripsi]\`
• \`!s\` / \`!sticker\` — ubah gambar/video jadi stiker (video ber-audio otomatis bersuara)
• \`!smute\` — stiker video tanpa suara
• \`!s [Pack] | [Author]\`

*Downloader*
• \`!tt [Link]\`
• \`!ytmp3 [Link]\`
• \`!ytmp4 [Link]\`

*Pencarian & Info*
• \`!google [Kata Kunci]\`
• \`!wiki [Kata Kunci]\`
• \`!berita\` — berita terbaru
• \`!cuaca [Kota]\` — info cuaca & UV
• \`!hargaemas\` — harga emas Antam
• \`!kurs [Mata Uang]\` — contoh \`!kurs USD\`
• \`!jadwalbola\` — jadwal & hasil bola

*Asisten & Sistem*
• \`!rekap\` — kartu rekap mingguan (PNG)
• \`!status\` — cek kesehatan sistem, RAM & MySQL
• \`!info\`
• \`!ping\``;

        await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
    }
};
