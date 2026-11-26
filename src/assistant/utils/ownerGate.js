/**
 * Owner DM Gate for Niki Personal Assistant.
 * Normalizes WhatsApp JIDs/phone numbers (including Baileys v7 @lid and :device suffixes)
 * and verifies that incoming messages are direct messages from the configured owner.
 */

function normalizePhone(jidOrPhone) {
    if (!jidOrPhone) return '';
    const base = String(jidOrPhone).split('@')[0].split(':')[0];
    let digits = base.replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('08')) {
        digits = `62${digits.slice(1)}`;
    }
    return digits;
}

function isOwnerDm(msg, ownerJidEnv) {
    if (!ownerJidEnv || !msg?.key || msg.key.fromMe) {
        return false;
    }

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') {
        return false;
    }

    const ownerDigits = normalizePhone(ownerJidEnv);
    if (!ownerDigits) {
        return false;
    }

    const candidates = [
        msg.key.remoteJid,
        msg.key.remoteJidAlt,
        msg.key.senderPn
    ]
        .map(normalizePhone)
        .filter(Boolean);

    return candidates.includes(ownerDigits);
}

module.exports = {
    normalizePhone,
    isOwnerDm
};
