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

function isOwnerGroupMessage(msg, ownerJidEnv) {
    if (!ownerJidEnv || !msg?.key || msg.key.fromMe) {
        return false;
    }

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || !remoteJid.endsWith('@g.us')) {
        return false;
    }

    const ownerDigits = normalizePhone(ownerJidEnv);
    if (!ownerDigits) {
        return false;
    }

    const candidates = [
        msg.key.participant,
        msg.key.participantAlt,
        msg.key.senderPn,
        msg.participant
    ]
        .map(normalizePhone)
        .filter(Boolean);

    return candidates.includes(ownerDigits);
}

function isOwnerMessage(msg, ownerJidEnv) {
    return isOwnerDm(msg, ownerJidEnv) || isOwnerGroupMessage(msg, ownerJidEnv);
}

function extractSenderPhones(msg) {
    if (!msg?.key || msg.key.fromMe) {
        return [];
    }
    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter')) {
        return [];
    }

    const rawCandidates = remoteJid.endsWith('@g.us')
        ? [msg.key.participant, msg.key.participantAlt, msg.key.senderPn, msg.participant]
        : [msg.key.remoteJid, msg.key.remoteJidAlt, msg.key.senderPn];

    return Array.from(new Set(rawCandidates.map(normalizePhone).filter(Boolean)));
}

function normalizeJidUserPart(jid) {
    if (!jid) return '';
    return String(jid).split('@')[0].split(':')[0].trim().toLowerCase();
}

function isGroupNikiTrigger({ text = '', contextInfo = null, botUser = null } = {}) {
    const cleanText = String(text || '').trim();
    if (/\b(nik|niki)\b/i.test(cleanText)) {
        return true;
    }

    const botIds = new Set(
        [botUser?.id, botUser?.lid]
            .map(normalizeJidUserPart)
            .filter(Boolean)
    );
    if (botIds.size === 0 || !contextInfo || typeof contextInfo !== 'object') {
        return false;
    }

    const mentioned = Array.isArray(contextInfo.mentionedJid) ? contextInfo.mentionedJid : [];
    for (const jid of mentioned) {
        if (botIds.has(normalizeJidUserPart(jid))) {
            return true;
        }
    }

    if (contextInfo.quotedMessage && contextInfo.participant) {
        if (botIds.has(normalizeJidUserPart(contextInfo.participant))) {
            return true;
        }
    }

    return false;
}

module.exports = {
    normalizePhone,
    isOwnerDm,
    isOwnerGroupMessage,
    isOwnerMessage,
    extractSenderPhones,
    isGroupNikiTrigger
};
