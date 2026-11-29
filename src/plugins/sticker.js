const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { prepareWAMessageMedia } = require('@whiskeysockets/baileys');
const { Sticker, StickerTypes, Exif } = require('wa-sticker-formatter');
const {
    installSoundStickerProtoHooks,
    registerPendingAudioSticker,
    clearPendingAudioSticker,
    getEmbeddedStickerAudio
} = require('./soundStickerProto');

const execFileAsync = promisify(execFile);

const MAX_WEBP_BYTES = 495 * 1024;
const MAX_OGG_BYTES = 900 * 1024;
const DEFAULT_VIDEO_MAX_SECONDS = 8;
const DEFAULT_AUDIO_MAX_SECONDS = 10;

installSoundStickerProtoHooks();

async function withTempDir(fn) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-sticker-'));
    try {
        return await fn(dir);
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

function isWebpBuffer(buffer) {
    return Buffer.isBuffer(buffer)
        && buffer.length >= 12
        && buffer.toString('ascii', 0, 4) === 'RIFF'
        && buffer.toString('ascii', 8, 12) === 'WEBP';
}

function isAnimatedWebpBuffer(buffer) {
    return isWebpBuffer(buffer) && buffer.includes(Buffer.from('ANIM', 'ascii'));
}

async function addWebpExif(webpBuffer, packName = 'Bot-Wa', authorName = 'By Putra') {
    const exif = new Exif({ pack: packName, author: authorName });
    return await exif.add(webpBuffer);
}

/**
 * Konversi buffer gambar/video menjadi Stiker WhatsApp WebP dengan Exif.
 * @param {Buffer} buffer - Buffer media asli
 * @param {string} packName - Nama paket stiker
 * @param {string} authorName - Nama pembuat stiker
 * @returns {Promise<Buffer>} - Buffer WebP Stiker
 */
async function createWhatsAppSticker(buffer, packName = 'Bot-Wa', authorName = 'Putra Ganteng') {
    const sticker = new Sticker(buffer, {
        pack: packName,
        author: authorName,
        type: StickerTypes.FULL,
        quality: 50,
        background: 'transparent'
    });
    return await sticker.toBuffer();
}

/**
 * Inspect media duration and audio stream presence with ffprobe.
 * @param {string} filePath
 * @returns {Promise<{durationSec: number, hasAudio: boolean}>}
 */
async function probeMedia(filePath) {
    try {
        const { stdout } = await execFileAsync('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration:stream=codec_type',
            '-of', 'json',
            filePath
        ]);
        const parsed = JSON.parse(stdout || '{}');
        const durationSec = Number(parsed?.format?.duration) || 0;
        const hasAudio = Array.isArray(parsed?.streams)
            && parsed.streams.some((s) => s.codec_type === 'audio');
        return { durationSec, hasAudio };
    } catch {
        return { durationSec: 0, hasAudio: false };
    }
}

function buildVideoScaleFilter(fps, size) {
    const base = `fps=${fps},format=rgba,scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
    return size < 512 ? `${base},scale=512:512:flags=fast_bilinear` : base;
}

function buildVideoProfiles(actualDurationSec, maxSeconds = DEFAULT_VIDEO_MAX_SECONDS) {
    const cap = actualDurationSec > 0
        ? Math.max(1, Math.min(Math.ceil(actualDurationSec), maxSeconds))
        : maxSeconds;
    return [
        { duration: cap, fps: 15, quality: 60, size: 512 },
        { duration: Math.min(cap, 6), fps: 12, quality: 45, size: 512 },
        { duration: Math.min(cap, 4), fps: 10, quality: 30, size: 512 },
        { duration: Math.min(cap, 3), fps: 8, quality: 20, size: 384 },
        { duration: Math.min(cap, 2), fps: 6, quality: 15, size: 320 }
    ];
}

async function convertVideoToAnimatedWebp(inputPath, outWebpPath, packName, authorName, durationHint = 0, maxSeconds = DEFAULT_VIDEO_MAX_SECONDS) {
    const profiles = buildVideoProfiles(durationHint, maxSeconds);
    let lastBuffer = null;
    let lastDuration = profiles[0].duration;

    for (const profile of profiles) {
        await execFileAsync('ffmpeg', [
            '-y', '-i', inputPath,
            '-t', String(profile.duration),
            '-vf', buildVideoScaleFilter(profile.fps, profile.size),
            '-vcodec', 'libwebp',
            '-lossless', '0',
            '-compression_level', '6',
            '-q:v', String(profile.quality),
            '-loop', '0',
            '-preset', 'picture',
            '-an',
            '-fps_mode', 'passthrough',
            outWebpPath
        ]);

        const rawWebp = await fs.readFile(outWebpPath);
        lastBuffer = await addWebpExif(rawWebp, packName, authorName);
        lastDuration = profile.duration;

        if (lastBuffer.length <= MAX_WEBP_BYTES) {
            return { stickerBuffer: lastBuffer, durationSec: lastDuration };
        }
    }

    return { stickerBuffer: lastBuffer, durationSec: lastDuration };
}

async function convertToOpusOgg(inputPath, outOggPath, maxSeconds = DEFAULT_AUDIO_MAX_SECONDS) {
    const bitrates = ['64k', '32k'];
    let audioBuffer = null;

    for (const bitrate of bitrates) {
        await execFileAsync('ffmpeg', [
            '-y', '-i', inputPath,
            '-vn', '-map', '0:a:0',
            '-t', String(maxSeconds),
            '-c:a', 'libopus',
            '-b:a', bitrate,
            '-ac', '1',
            '-ar', '48000',
            '-avoid_negative_ts', 'make_zero',
            outOggPath
        ]);
        audioBuffer = await fs.readFile(outOggPath);
        if (audioBuffer.length <= MAX_OGG_BYTES) break;
    }

    const { durationSec } = await probeMedia(outOggPath);
    const seconds = Math.max(1, Math.min(maxSeconds, Math.round(durationSec || maxSeconds)));
    return { audioBuffer, seconds };
}

/**
 * Convert a video buffer into an animated WebP sticker and optional OGG/Opus audio track.
 */
async function buildStickerFromVideo(videoBuffer, {
    packName = 'Bot-Wa',
    authorName = 'By Putra',
    includeAudio = true,
    audioSourceBuffer = null,
    maxVideoSeconds = DEFAULT_VIDEO_MAX_SECONDS,
    maxAudioSeconds = DEFAULT_AUDIO_MAX_SECONDS
} = {}) {
    return await withTempDir(async (dir) => {
        const videoPath = path.join(dir, 'input.mp4');
        const webpPath = path.join(dir, 'sticker.webp');
        const oggPath = path.join(dir, 'audio.ogg');

        await fs.writeFile(videoPath, videoBuffer);
        const { durationSec, hasAudio } = await probeMedia(videoPath);
        const { stickerBuffer, durationSec: usedDuration } = await convertVideoToAnimatedWebp(
            videoPath,
            webpPath,
            packName,
            authorName,
            durationSec,
            maxVideoSeconds
        );

        let audioBuffer = null;
        let seconds = 0;

        if (audioSourceBuffer) {
            const audioInPath = path.join(dir, 'audio_in.bin');
            await fs.writeFile(audioInPath, audioSourceBuffer);
            const probeAudio = await probeMedia(audioInPath);
            if (!probeAudio.hasAudio) {
                throw new Error('Media audio yang di-reply tidak memiliki track suara.');
            }
            ({ audioBuffer, seconds } = await convertToOpusOgg(audioInPath, oggPath, maxAudioSeconds));
        } else if (includeAudio && hasAudio) {
            ({ audioBuffer, seconds } = await convertToOpusOgg(videoPath, oggPath, Math.min(usedDuration, maxAudioSeconds)));
        }

        return {
            stickerBuffer,
            audioBuffer,
            seconds,
            isAnimated: true,
            hasAudio: Boolean(audioBuffer)
        };
    });
}

/**
 * Pair a static image or existing WebP sticker with an external audio buffer into a Sound Sticker.
 */
async function buildSoundStickerFromVisualAndAudio(visualBuffer, audioBuffer, {
    packName = 'Bot-Wa',
    authorName = 'By Putra',
    isAnimatedHint = null,
    maxAudioSeconds = DEFAULT_AUDIO_MAX_SECONDS
} = {}) {
    return await withTempDir(async (dir) => {
        const audioInPath = path.join(dir, 'audio_in.bin');
        const oggPath = path.join(dir, 'audio.ogg');
        await fs.writeFile(audioInPath, audioBuffer);

        const { hasAudio } = await probeMedia(audioInPath);
        if (!hasAudio) {
            throw new Error('Pesan yang dibalas tidak memiliki audio yang valid.');
        }

        const stickerBuffer = isWebpBuffer(visualBuffer)
            ? await addWebpExif(visualBuffer, packName, authorName)
            : await createWhatsAppSticker(visualBuffer, packName, authorName);

        const isAnimated = typeof isAnimatedHint === 'boolean'
            ? isAnimatedHint
            : isAnimatedWebpBuffer(stickerBuffer);

        const { audioBuffer: oggBuffer, seconds } = await convertToOpusOgg(audioInPath, oggPath, maxAudioSeconds);

        return {
            stickerBuffer,
            audioBuffer: oggBuffer,
            seconds,
            isAnimated,
            hasAudio: true
        };
    });
}

/**
 * Upload OGG/Opus audio and send a WhatsApp Sound Sticker via sock.sendMessage + tag-134 encode hook.
 */
async function sendSoundSticker(sock, chatJid, soundSticker, quotedMsg = null) {
    const { stickerBuffer, audioBuffer, seconds, isAnimated = true } = soundSticker;
    const audioMedia = await prepareWAMessageMedia(
        { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
        { upload: sock.waUploadToServer }
    );

    if (!audioMedia?.audioMessage) {
        throw new Error('Gagal menyiapkan media audio stiker.');
    }
    if (!audioMedia.audioMessage.seconds) {
        audioMedia.audioMessage.seconds = Math.max(1, Number(seconds) || 1);
    }

    const sha256B64 = crypto.createHash('sha256').update(stickerBuffer).digest('base64');
    registerPendingAudioSticker(sha256B64, audioMedia.audioMessage);

    try {
        return await sock.sendMessage(
            chatJid,
            { sticker: stickerBuffer, isAnimated: Boolean(isAnimated), width: 512, height: 512 },
            quotedMsg ? { quoted: quotedMsg } : undefined
        );
    } finally {
        clearPendingAudioSticker(sha256B64);
    }
}

module.exports = {
    createWhatsAppSticker,
    buildStickerFromVideo,
    buildSoundStickerFromVisualAndAudio,
    sendSoundSticker,
    probeMedia,
    addWebpExif,
    isWebpBuffer,
    isAnimatedWebpBuffer,
    getEmbeddedStickerAudio
};
