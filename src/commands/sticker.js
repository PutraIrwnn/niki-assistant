const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const {
    createWhatsAppSticker,
    buildStickerFromVideo,
    buildSoundStickerFromVisualAndAudio,
    sendSoundSticker,
    getEmbeddedStickerAudio
} = require('../plugins/sticker');
const { saveSystemLog } = require('../utils/logger');

function unwrapMessage(message) {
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

function getContextInfo(unwrapped) {
    if (!unwrapped || typeof unwrapped !== 'object') return null;
    for (const key of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'stickerMessage', 'audioMessage', 'documentMessage']) {
        if (unwrapped[key]?.contextInfo) return unwrapped[key].contextInfo;
    }
    const firstKey = Object.keys(unwrapped)[0];
    return unwrapped[firstKey]?.contextInfo || null;
}

function pickVisualSource(unwrapped) {
    if (!unwrapped) return null;
    if (unwrapped.imageMessage) return { kind: 'image', protoKey: 'imageMessage', node: unwrapped.imageMessage };
    if (unwrapped.videoMessage) return { kind: 'video', protoKey: 'videoMessage', node: unwrapped.videoMessage };
    if (unwrapped.stickerMessage) return { kind: 'sticker', protoKey: 'stickerMessage', node: unwrapped.stickerMessage };
    const docMime = unwrapped.documentMessage?.mimetype || '';
    if (docMime.startsWith('video/')) return { kind: 'video', protoKey: 'documentMessage', node: unwrapped.documentMessage };
    if (docMime.startsWith('image/')) return { kind: 'image', protoKey: 'documentMessage', node: unwrapped.documentMessage };
    return null;
}

function pickAudioSource(unwrapped) {
    if (!unwrapped) return null;
    if (unwrapped.audioMessage) return { protoKey: 'audioMessage', node: unwrapped.audioMessage };
    if (unwrapped.videoMessage) return { protoKey: 'videoMessage', node: unwrapped.videoMessage };
    const docMime = unwrapped.documentMessage?.mimetype || '';
    if (docMime.startsWith('audio/') || docMime.startsWith('video/')) {
        return { protoKey: 'documentMessage', node: unwrapped.documentMessage };
    }
    if (unwrapped.stickerMessage) {
        const embeddedAudio = getEmbeddedStickerAudio(unwrapped.stickerMessage);
        if (embeddedAudio) return { protoKey: 'audioMessage', node: embeddedAudio };
    }
    return null;
}

function parseStickerArgs(messageText = '') {
    const trimmed = String(messageText || '').trim();
    const aliasMatch = trimmed.match(/^!(sa|smute|soundsticker|stickeraudio|sticker|s)\b\s*/i);
    const usedAlias = (aliasMatch?.[1] || '').toLowerCase();
    let rawArgs = aliasMatch ? trimmed.slice(aliasMatch[0].length).trim() : trimmed;

    let muteAudio = usedAlias === 'smute';
    if (/\s*--(mute|nosound)\b/i.test(rawArgs)) {
        muteAudio = true;
        rawArgs = rawArgs.replace(/\s*--(mute|nosound)\b/gi, '').trim();
    } else if (/^(mute|nosound|tanpa\s*suara)$/i.test(rawArgs)) {
        muteAudio = true;
        rawArgs = '';
    }

    let packName = 'Bot-Wa';
    let authorName = 'By Putra';
    if (rawArgs.length > 0) {
        const splitArgs = rawArgs.split('|');
        if (splitArgs[0]?.trim()) packName = splitArgs[0].trim();
        if (splitArgs[1]?.trim()) authorName = splitArgs[1].trim();
        else authorName = 'Bot-Wa';
    }

    return { packName, authorName, muteAudio };
}

async function downloadSourceBuffer(sock, source, msg, chatJid, quotedMeta = null) {
    const container = quotedMeta
        ? {
            key: {
                remoteJid: chatJid,
                id: quotedMeta.stanzaId || msg.key?.id,
                participant: quotedMeta.participant,
                fromMe: false
            },
            message: { [source.protoKey]: source.node }
        }
        : {
            key: msg.key,
            message: { [source.protoKey]: source.node }
        };

    return await downloadMediaMessage(container, 'buffer', {}, {
        reuploadRequest: sock.updateMediaMessage
    });
}

module.exports = {
    name: 'sticker',
    aliases: ['!s', '!sticker', '!sa', '!stickeraudio', '!soundsticker', '!smute'],
    parseStickerArgs,
    async execute(sock, msg, chatJid, messageText) {
        const directUnwrapped = unwrapMessage(msg.message);
        const contextInfo = getContextInfo(directUnwrapped);
        const quotedUnwrapped = contextInfo?.quotedMessage ? unwrapMessage(contextInfo.quotedMessage) : null;
        const quotedMeta = quotedUnwrapped
            ? { stanzaId: contextInfo.stanzaId, participant: contextInfo.participant }
            : null;

        const directVisual = pickVisualSource(directUnwrapped);
        const quotedVisual = pickVisualSource(quotedUnwrapped);
        const visualSource = directVisual || quotedVisual;
        const visualIsQuoted = !directVisual && Boolean(quotedVisual);

        // If user sent a visual replying to an audio/video/sound-sticker, pair the quoted audio with it
        let audioSource = directVisual && quotedUnwrapped ? pickAudioSource(quotedUnwrapped) : null;
        if (!audioSource && visualSource?.kind === 'sticker') {
            const embeddedAudio = getEmbeddedStickerAudio(visualSource.node);
            if (embeddedAudio) {
                audioSource = { protoKey: 'audioMessage', node: embeddedAudio };
            }
        }

        if (!visualSource) {
            const quotedHasAudio = Boolean(pickAudioSource(quotedUnwrapped));
            const helpText = quotedHasAudio
                ? '⚠️ Untuk membuat stiker bersuara dari audio/VN, kirim gambar/video/stiker dengan caption *!s* sambil membalas (reply) audio tersebut.'
                : '⚠️ Kirim atau balas (reply) gambar/video dengan *!s*.\n• Video ber-audio otomatis jadi *stiker bersuara* (Sound Sticker)\n• Gunakan *!smute* jika ingin stiker video tanpa suara\n• Balas audio/VN dengan gambar + caption *!s* untuk stiker gambar bersuara.';
            await sock.sendMessage(chatJid, { text: helpText }, { quoted: msg });
            return;
        }

        const { packName, authorName, muteAudio } = parseStickerArgs(messageText);
        if (muteAudio) audioSource = null;

        await sock.sendMessage(chatJid, { text: '⏳ Sedang membuat stiker, mohon tunggu...' }, { quoted: msg });

        try {
            await sock.sendPresenceUpdate?.('composing', chatJid).catch(() => {});

            const visualBuffer = await downloadSourceBuffer(
                sock,
                visualSource,
                msg,
                chatJid,
                visualIsQuoted ? quotedMeta : null
            );

            const audioBuffer = audioSource
                ? await downloadSourceBuffer(
                    sock,
                    audioSource,
                    msg,
                    chatJid,
                    directVisual && quotedUnwrapped ? quotedMeta : (visualIsQuoted ? quotedMeta : null)
                )
                : null;

            let isSoundSticker = false;

            if (visualSource.kind === 'video') {
                const result = await buildStickerFromVideo(visualBuffer, {
                    packName,
                    authorName,
                    includeAudio: !muteAudio,
                    audioSourceBuffer: audioBuffer
                });

                if (result.hasAudio && result.audioBuffer) {
                    isSoundSticker = true;
                    await sendSoundSticker(sock, chatJid, result, msg);
                } else {
                    await sock.sendMessage(chatJid, {
                        sticker: result.stickerBuffer,
                        isAnimated: true,
                        width: 512,
                        height: 512
                    }, { quoted: msg });
                }
            } else if (audioBuffer) {
                const isAnimatedHint = visualSource.kind === 'sticker'
                    ? Boolean(visualSource.node?.isAnimated)
                    : false;
                const result = await buildSoundStickerFromVisualAndAudio(visualBuffer, audioBuffer, {
                    packName,
                    authorName,
                    isAnimatedHint
                });
                isSoundSticker = true;
                await sendSoundSticker(sock, chatJid, result, msg);
            } else {
                const stickerBuffer = await createWhatsAppSticker(visualBuffer, packName, authorName);
                await sock.sendMessage(chatJid, { sticker: stickerBuffer }, { quoted: msg });
            }

            await sock.sendPresenceUpdate?.('paused', chatJid).catch(() => {});
            const jenis = isSoundSticker ? 'Sound Sticker (ber-audio)' : 'Stiker WhatsApp';
            await saveSystemLog(chatJid, `User baru saja membuat ${jenis} dengan nama pack "${packName}" dan author "${authorName}".`);
        } catch (error) {
            console.error('❌ Error membuat stiker:', error);
            await sock.sendPresenceUpdate?.('paused', chatJid).catch(() => {});
            await sock.sendMessage(
                chatJid,
                { text: '❌ Gagal membuat stiker. ' + (error.message || 'Coba gunakan gambar atau video (maks 10 detik) yang valid.') },
                { quoted: msg }
            );
        }
    }
};
