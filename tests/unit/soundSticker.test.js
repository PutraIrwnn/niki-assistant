const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { proto, generateWAMessageContent } = require('@whiskeysockets/baileys');

const {
    installSoundStickerProtoHooks,
    registerPendingAudioSticker,
    clearPendingAudioSticker,
    getEmbeddedStickerAudio
} = require('../../src/plugins/soundStickerProto');
const {
    buildStickerFromVideo,
    sendSoundSticker,
    isWebpBuffer,
    isAnimatedWebpBuffer
} = require('../../src/plugins/sticker');
const { parseStickerArgs } = require('../../src/commands/sticker');

const execFileAsync = promisify(execFile);

test('soundStickerProto encodes tag 134 sound sticker and decodes sticker + embedded audio', () => {
    installSoundStickerProtoHooks();
    installSoundStickerProtoHooks(); // idempotent

    const stickerSha = crypto.createHash('sha256').update(Buffer.from('webp-bytes')).digest();
    const audioSha = crypto.createHash('sha256').update(Buffer.from('ogg-bytes')).digest();
    const shaB64 = stickerSha.toString('base64');

    const audioMsg = proto.Message.AudioMessage.create({
        url: 'https://mmg.whatsapp.net/o1/v/t62.7114-24/audio',
        mimetype: 'audio/ogg; codecs=opus',
        fileSha256: audioSha,
        fileLength: 1234,
        seconds: 4,
        ptt: false,
        mediaKey: Buffer.alloc(32, 1),
        fileEncSha256: Buffer.alloc(32, 2),
        directPath: '/o1/v/t62.7114-24/audio'
    });

    const stickerMsg = proto.Message.StickerMessage.create({
        url: 'https://mmg.whatsapp.net/o1/v/t62.15575-24/sticker',
        mimetype: 'image/webp',
        fileSha256: stickerSha,
        fileLength: 5678,
        width: 512,
        height: 512,
        isAnimated: true,
        mediaKey: Buffer.alloc(32, 3),
        fileEncSha256: Buffer.alloc(32, 4),
        directPath: '/o1/v/t62.15575-24/sticker'
    });

    registerPendingAudioSticker(shaB64, audioMsg);
    try {
        const topEncoded = proto.Message.encode({
            stickerMessage: stickerMsg,
            messageContextInfo: { messageSecret: Buffer.alloc(32, 9) }
        }).finish();

        const decoded = proto.Message.decode(topEncoded);
        assert.ok(decoded.stickerMessage, 'decoded message should contain unwrapped stickerMessage');
        assert.equal(decoded.stickerMessage.isAnimated, true);
        assert.equal(decoded.stickerMessage.width, 512);
        assert.ok(decoded.messageContextInfo, 'sibling fields on Message must be preserved');

        const embedded = getEmbeddedStickerAudio(decoded.stickerMessage);
        assert.ok(embedded, 'embedded AudioMessage should be extracted into WeakMap');
        assert.equal(embedded.mimetype, 'audio/ogg; codecs=opus');
        assert.equal(Number(embedded.seconds), 4);

        // Nested encode inside deviceSentMessage (uses writer.fork() + ldelim())
        const dsmEncoded = proto.Message.encode({
            deviceSentMessage: {
                destinationJid: '628123456789@s.whatsapp.net',
                message: { stickerMessage: stickerMsg }
            }
        }).finish();
        const dsmDecoded = proto.Message.decode(dsmEncoded);
        const innerSticker = dsmDecoded.deviceSentMessage?.message?.stickerMessage;
        assert.ok(innerSticker, 'nested deviceSentMessage should unwrap tag 134 stickerMessage');
        assert.equal(getEmbeddedStickerAudio(innerSticker)?.mimetype, 'audio/ogg; codecs=opus');
    } finally {
        clearPendingAudioSticker(shaB64);
    }

    // Without pending registration, sticker encodes normally without embedded audio
    const plainEncoded = proto.Message.encode({ stickerMessage: stickerMsg }).finish();
    const plainDecoded = proto.Message.decode(plainEncoded);
    assert.ok(plainDecoded.stickerMessage);
    assert.equal(getEmbeddedStickerAudio(plainDecoded.stickerMessage), null);
});

test('parseStickerArgs parses pack, author, and mute flags', () => {
    assert.deepEqual(parseStickerArgs('!s'), {
        packName: 'Bot-Wa',
        authorName: 'By Putra',
        muteAudio: false
    });
    assert.deepEqual(parseStickerArgs('!s My Pack | Niki'), {
        packName: 'My Pack',
        authorName: 'Niki',
        muteAudio: false
    });
    assert.deepEqual(parseStickerArgs('!smute Silent Pack'), {
        packName: 'Silent Pack',
        authorName: 'Bot-Wa',
        muteAudio: true
    });
    assert.deepEqual(parseStickerArgs('!sa --nosound My Pack | Author'), {
        packName: 'My Pack',
        authorName: 'Author',
        muteAudio: true
    });
});

test('buildStickerFromVideo creates animated WebP + OGG/Opus and sendSoundSticker encodes tag 134', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-test-vid-'));
    const sampleMp4 = path.join(tmpDir, 'sample.mp4');

    try {
        await execFileAsync('ffmpeg', [
            '-y',
            '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1.5:r=15',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-shortest',
            sampleMp4
        ]);
        const videoBuffer = await fs.readFile(sampleMp4);

        const soundResult = await buildStickerFromVideo(videoBuffer, {
            packName: 'TestPack',
            authorName: 'NikiBot',
            includeAudio: true
        });

        assert.equal(soundResult.isAnimated, true);
        assert.equal(soundResult.hasAudio, true);
        assert.equal(isWebpBuffer(soundResult.stickerBuffer), true);
        assert.equal(isAnimatedWebpBuffer(soundResult.stickerBuffer), true);
        assert.ok(soundResult.stickerBuffer.length <= 495 * 1024);
        assert.equal(soundResult.audioBuffer.subarray(0, 4).toString('ascii'), 'OggS');
        assert.ok(soundResult.audioBuffer.includes(Buffer.from('OpusHead', 'ascii')));

        const mutedResult = await buildStickerFromVideo(videoBuffer, {
            packName: 'TestPack',
            authorName: 'NikiBot',
            includeAudio: false
        });
        assert.equal(mutedResult.hasAudio, false);
        assert.equal(mutedResult.audioBuffer, null);

        let sentEncodedBytes = null;
        const mockSock = {
            waUploadToServer: async (_filePath, { fileEncSha256B64 }) => ({
                mediaUrl: `https://mmg.whatsapp.net/mock/${encodeURIComponent(fileEncSha256B64)}`,
                directPath: `/mock/${fileEncSha256B64}`
            }),
            sendMessage: async (_jid, content) => {
                const generated = await generateWAMessageContent(content, {
                    upload: mockSock.waUploadToServer
                });
                sentEncodedBytes = proto.Message.encode(generated).finish();
                return { key: { id: 'MOCK123' }, message: generated };
            }
        };

        await sendSoundSticker(mockSock, '628123456789@s.whatsapp.net', soundResult);
        assert.ok(sentEncodedBytes, 'sendMessage should have encoded the sound sticker');

        const decoded = proto.Message.decode(sentEncodedBytes);
        assert.ok(decoded.stickerMessage);
        const embedded = getEmbeddedStickerAudio(decoded.stickerMessage);
        assert.ok(embedded);
        assert.equal(embedded.mimetype, 'audio/ogg; codecs=opus');
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
});
