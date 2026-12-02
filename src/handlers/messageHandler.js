const fs = require('fs');
const path = require('path');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const db = require('../config/db');
const rateLimiter = require('../utils/rateLimiter');
const { logChat } = require('../utils/logger');
const { isOwnerDm, isOwnerGroupMessage, isGroupNikiTrigger } = require('../assistant/utils/ownerGate');

// Muat semua file command utilitas secara dinamis
const commands = [];
const commandsPath = path.join(__dirname, '../commands');
const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

for (const file of commandFiles) {
    const cmd = require(`../commands/${file}`);
    commands.push(cmd);
}

function unwrapMessage(message) {
    let current = message;
    while (current) {
        if (current.ephemeralMessage?.message) {
            current = current.ephemeralMessage.message;
        } else if (current.viewOnceMessage?.message) {
            current = current.viewOnceMessage.message;
        } else if (current.viewOnceMessageV2?.message) {
            current = current.viewOnceMessageV2.message;
        } else if (current.viewOnceMessageV2Extension?.message) {
            current = current.viewOnceMessageV2Extension.message;
        } else if (current.documentWithCaptionMessage?.message) {
            current = current.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }
    return current;
}

function pickMediaSource(unwrapped, msg, chatJid, quotedStanzaId) {
    const directKey = unwrapped.imageMessage
        ? 'imageMessage'
        : (unwrapped.documentMessage
            ? 'documentMessage'
            : (unwrapped.audioMessage ? 'audioMessage' : null));
    if (directKey) {
        const mediaNode = unwrapped[directKey];
        return {
            mediaKey: directKey,
            mediaNode,
            mediaContainer: {
                key: msg.key,
                message: { [directKey]: mediaNode }
            }
        };
    }

    const messageType = Object.keys(unwrapped)[0];
    const contextInfo = unwrapped.extendedTextMessage?.contextInfo ||
        unwrapped.imageMessage?.contextInfo ||
        unwrapped.documentMessage?.contextInfo ||
        unwrapped.videoMessage?.contextInfo ||
        unwrapped.audioMessage?.contextInfo ||
        unwrapped[messageType]?.contextInfo;
    const quotedUnwrapped = contextInfo?.quotedMessage ? unwrapMessage(contextInfo.quotedMessage) : null;
    if (!quotedUnwrapped) return null;

    const quotedKey = quotedUnwrapped.imageMessage
        ? 'imageMessage'
        : (quotedUnwrapped.documentMessage
            ? 'documentMessage'
            : (quotedUnwrapped.audioMessage ? 'audioMessage' : null));
    if (!quotedKey) return null;

    const mediaNode = quotedUnwrapped[quotedKey];
    return {
        mediaKey: quotedKey,
        mediaNode,
        mediaContainer: {
            key: {
                remoteJid: chatJid,
                id: quotedStanzaId || msg.key?.id,
                fromMe: false
            },
            message: { [quotedKey]: mediaNode }
        }
    };
}

function findMatchingCommand(commandText) {
    const lower = String(commandText || '').trim().toLowerCase();
    if (!lower) return null;
    let best = null;
    for (const cmd of commands) {
        for (const alias of (cmd.aliases || [])) {
            const a = String(alias || '').toLowerCase();
            if (lower === a || lower.startsWith(a + ' ')) {
                if (!best || a.length > best.alias.length) {
                    best = { cmd, alias: a };
                }
            }
        }
    }
    return best;
}

async function executeUtilityCommand(sock, msg, chatJid, senderJid, rawCommandText) {
    const trimmed = String(rawCommandText || '').trim();
    if (!trimmed) {
        return { ok: false, error: 'Command kosong.' };
    }
    const normalizedCmd = trimmed.startsWith('!') ? trimmed : `!${trimmed}`;
    const matched = findMatchingCommand(normalizedCmd);
    if (!matched) {
        return { ok: false, error: `Command "${normalizedCmd}" tidak dikenal.` };
    }
    await matched.cmd.execute(sock, msg, chatJid, normalizedCmd, senderJid);
    return {
        ok: true,
        command: normalizedCmd,
        executedCommand: matched.cmd.name,
        alreadySentToChat: true
    };
}

function describeAvailableMedia(unwrapped, contextInfo) {
    const found = [];
    const mediaKeys = ['imageMessage', 'videoMessage', 'stickerMessage', 'audioMessage', 'documentMessage'];
    for (const k of mediaKeys) {
        if (unwrapped?.[k]) {
            const mime = unwrapped[k].mimetype ? ` (${unwrapped[k].mimetype})` : '';
            found.push(`direct:${k}${mime}`);
        }
    }
    const quoted = contextInfo?.quotedMessage ? unwrapMessage(contextInfo.quotedMessage) : null;
    if (quoted) {
        for (const k of mediaKeys) {
            if (quoted[k]) {
                const mime = quoted[k].mimetype ? ` (${quoted[k].mimetype})` : '';
                found.push(`quoted:${k}${mime}`);
            }
        }
    }
    return found;
}

async function handleMessage(sock, msg) {
    if (!msg?.message || !msg?.key?.remoteJid) return;
    if (msg.key.remoteJid === 'status@broadcast' || msg.key.remoteJid.endsWith('@broadcast') || msg.key.remoteJid.endsWith('@newsletter')) {
        return;
    }

    const unwrapped = unwrapMessage(msg.message);
    if (!unwrapped) return;

    const messageType = Object.keys(unwrapped)[0];
    if (messageType === 'protocolMessage') return;

    const messageText = unwrapped.conversation ||
        unwrapped.extendedTextMessage?.text ||
        unwrapped.imageMessage?.caption ||
        unwrapped.videoMessage?.caption ||
        unwrapped.documentMessage?.caption || '';

    const contextInfo = unwrapped.extendedTextMessage?.contextInfo ||
        unwrapped.imageMessage?.contextInfo ||
        unwrapped.documentMessage?.contextInfo ||
        unwrapped.videoMessage?.contextInfo ||
        unwrapped.audioMessage?.contextInfo ||
        unwrapped.stickerMessage?.contextInfo ||
        unwrapped[messageType]?.contextInfo ||
        null;

    const chatJid = msg.key.remoteJid;
    const senderJid = msg.key.participant || chatJid;
    const isGroup = chatJid.endsWith('@g.us');
    const ownerJidConfig = process.env.OWNER_JID || process.env.ASSISTANT_OWNER_JID;
    const ownerDm = isOwnerDm(msg, ownerJidConfig);
    const ownerGroup = isOwnerGroupMessage(msg, ownerJidConfig);
    let guestProfile = null;
    if (nikiAssistant && !ownerDm && !ownerGroup && typeof nikiAssistant.resolveGuest === 'function') {
        guestProfile = await nikiAssistant.resolveGuest(msg).catch(() => null);
    }
    const guestDm = Boolean(guestProfile && !isGroup);
    const guestGroup = Boolean(guestProfile && isGroup);
    const hasDirectMedia = Boolean(unwrapped.imageMessage || unwrapped.documentMessage || unwrapped.audioMessage);

    if (!messageText && !((ownerDm || guestDm) && nikiAssistant && hasDirectMedia)) return;

    if (msg.key.fromMe) {
        logChat('Niki', isGroup, messageText, true);
        return;
    } else {
        const senderName = msg.pushName || senderJid.split('@')[0];
        const fallbackLabel = unwrapped.audioMessage ? '[Voice Note]' : '[Media]';
        logChat(senderName, isGroup, messageText || fallbackLabel, false);
    }

    const isCommand = messageText.startsWith('!');
    if (isCommand) {
        try {
            const msgId = msg.key.id;
            const [existing] = await db.query('SELECT 1 FROM chat_logs WHERE message_id = ?', [msgId]);
            if (existing.length === 0) {
                await db.query('INSERT INTO chat_logs (message_id, chat_jid, sender_jid, role, message) VALUES (?, ?, ?, ?, ?)', [msgId, chatJid, senderJid, 'user', messageText]);
            }
        } catch (err) {
            console.error('Error saving chat log:', err);
        }
    }

    // --- Dynamic Utility Command Routing (open for all users) ---
    const matchedCmd = isCommand ? findMatchingCommand(messageText) : null;
    if (matchedCmd) {
        const { cmd, alias } = matchedCmd;
        const rateCheck = rateLimiter.check(senderJid, cmd.name, cmd.rateLimit);
        if (!rateCheck.allowed) {
            const waitSec = Math.ceil(rateCheck.retryAfterMs / 1000);
            await sock.sendMessage(chatJid, {
                text: `⏳ Sabar ya, kamu terlalu sering memakai perintah ini.\nCoba lagi dalam *${waitSec} detik*.`
            }, { quoted: msg });
            return;
        }

        try {
            await cmd.execute(sock, msg, chatJid, messageText, senderJid);
            return;
        } catch (err) {
            console.error(`Error executing ${alias}:`, err);
        }
    }

    // --- Niki Personal Assistant (Owner or whitelisted Guest in DM, or Group when triggered) ---
    const isAllowedDm = ownerDm || guestDm;
    const isAllowedGroup = ownerGroup || guestGroup;
    let allowGroupNiki = false;
    if (nikiAssistant && isAllowedGroup && !isCommand) {
        allowGroupNiki = isGroupNikiTrigger({
            text: messageText,
            contextInfo,
            botUser: sock?.user
        });
        if (!allowGroupNiki && ownerGroup && typeof nikiAssistant.hasActivePending === 'function') {
            allowGroupNiki = await nikiAssistant.hasActivePending(chatJid).catch(() => false);
        }
    }

    if (nikiAssistant && (isAllowedDm || allowGroupNiki) && !isCommand) {
        const senderRole = (ownerDm || ownerGroup) ? 'owner' : 'guest';
        const { quotedStanzaId, quotedText, isForwarded } = extractNikiContext(contextInfo);
        const mediaSummary = describeAvailableMedia(unwrapped, contextInfo);

        let media = null;
        const mediaSource = pickMediaSource(unwrapped, msg, chatJid, quotedStanzaId);
        if (mediaSource) {
            const { mediaKey, mediaNode, mediaContainer } = mediaSource;
            const defaultMime = mediaKey === 'imageMessage'
                ? 'image/jpeg'
                : (mediaKey === 'audioMessage' ? 'audio/ogg; codecs=opus' : 'application/octet-stream');
            const defaultFile = mediaKey === 'imageMessage'
                ? `image-${msg.key?.id || Date.now()}.jpg`
                : (mediaKey === 'audioMessage' ? `voice-note-${msg.key?.id || Date.now()}.ogg` : 'document');
            const mimetype = mediaNode.mimetype || defaultMime;
            const fileName = mediaNode.fileName || defaultFile;
            try {
                const downloader = typeof sock?.downloadMediaMessage === 'function'
                    ? sock.downloadMediaMessage
                    : downloadMediaMessage;
                const buffer = await downloader(mediaContainer, 'buffer', {}, {
                    reuploadRequest: sock?.updateMediaMessage
                });
                if (Buffer.isBuffer(buffer)) {
                    media = { buffer, fileName, mimetype, mimeType: mimetype };
                }
            } catch (err) {
                console.error('Failed to download media for Niki:', err);
            }
        }

        if (typeof sock?.sendPresenceUpdate === 'function') {
            await sock.sendPresenceUpdate('composing', chatJid).catch(() => {});
        }
        try {
            const reply = await nikiAssistant.handleIncoming(sock, msg, {
                chatJid,
                text: messageText,
                quotedStanzaId,
                quotedText,
                isForwarded,
                isGroup,
                mediaSummary,
                media,
                senderRole,
                guestProfile,
                runUtilityCommand: (commandText) => executeUtilityCommand(sock, msg, chatJid, senderJid, commandText)
            });
            if (reply) {
                const cleanReplyText = reply.text ? String(reply.text).trim() : '';
                if (Buffer.isBuffer(reply.voiceBuffer) && reply.voiceBuffer.length > 0 && cleanReplyText !== '__SILENT__') {
                    try {
                        await sock.sendMessage(chatJid, {
                            audio: reply.voiceBuffer,
                            mimetype: 'audio/ogg; codecs=opus',
                            ptt: true
                        }, { quoted: msg });
                    } catch {
                        if (cleanReplyText) {
                            await sock.sendMessage(chatJid, { text: cleanReplyText }, { quoted: msg });
                        }
                    }
                } else if (cleanReplyText && cleanReplyText !== '__SILENT__') {
                    await sock.sendMessage(chatJid, { text: cleanReplyText }, { quoted: msg });
                }
                if (Array.isArray(reply.imageAttachments)) {
                    for (const img of reply.imageAttachments) {
                        if (!img || !img.buffer) continue;
                        await sock.sendMessage(chatJid, {
                            image: img.buffer,
                            caption: img.caption || ''
                        }, { quoted: msg });
                    }
                }
                if (Array.isArray(reply.attachments)) {
                    for (const att of reply.attachments) {
                        if (!att || !att.buffer) continue;
                        await sock.sendMessage(chatJid, {
                            document: att.buffer,
                            mimetype: att.mimetype || 'application/octet-stream',
                            fileName: att.fileName || 'file'
                        }, { quoted: msg });
                    }
                }
            }
        } catch (err) {
            console.error('Error in Niki Assistant handler:', err);
            if (typeof sock?.sendMessage === 'function') {
                const errText = `${err?.status || ''} ${err?.message || ''}`;
                const isBusy = err?.status === 503 || err?.status === 429 ||
                    /\b(503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|timed out|timeout|fetch failed)\b/i.test(errText);
                const fallbackReply = isBusy
                    ? 'Maaf ya, server AI lagi agak penuh atau sibuk sebentar. Coba kirim ulang pesan kamu beberapa saat lagi ya.'
                    : 'Maaf ya, tadi ada kendala teknis pas memproses pesan kamu. Coba kirim ulang sebentar lagi ya.';
                await sock.sendMessage(chatJid, { text: fallbackReply }, { quoted: msg }).catch(() => {});
            }
        } finally {
            if (typeof sock?.sendPresenceUpdate === 'function') {
                await sock.sendPresenceUpdate('paused', chatJid).catch(() => {});
            }
        }
    }
}

function extractMessageText(content) {
    const inner = unwrapMessage(content);
    if (!inner || typeof inner !== 'object') return '';
    return inner.conversation ||
        inner.extendedTextMessage?.text ||
        inner.imageMessage?.caption ||
        inner.videoMessage?.caption ||
        inner.documentMessage?.caption ||
        '';
}

function extractNikiContext(contextInfo) {
    if (!contextInfo || typeof contextInfo !== 'object') {
        return { quotedStanzaId: null, quotedText: null, isForwarded: false };
    }
    const quotedStanzaId = contextInfo.stanzaId || null;
    const rawQuotedText = extractMessageText(contextInfo.quotedMessage).trim();
    const quotedText = rawQuotedText || null;
    const isForwarded = Boolean(contextInfo.isForwarded || (Number(contextInfo.forwardingScore) > 0));
    return { quotedStanzaId, quotedText, isForwarded };
}

let nikiAssistant = null;
function setNikiAssistant(assistant) {
    nikiAssistant = assistant;
}

module.exports = {
    handleMessage,
    totalCommands: commands.length,
    setNikiAssistant,
    getNikiAssistant: () => nikiAssistant,
    extractMessageText,
    extractNikiContext
};
