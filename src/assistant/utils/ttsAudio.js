/**
 * ttsAudio: Converts Gemini TTS WAV/audio buffers into WhatsApp PTT OGG/Opus buffers via FFmpeg.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

async function audioBufferToOpusPtt(inputBuffer, extHint = 'wav') {
    if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) {
        throw new Error('Audio buffer kosong.');
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'niki-tts-'));
    const inPath = path.join(dir, `input.${extHint}`);
    const outPath = path.join(dir, 'voice.ogg');

    try {
        await fs.writeFile(inPath, inputBuffer);
        await execFileAsync('ffmpeg', [
            '-y', '-i', inPath,
            '-vn',
            '-c:a', 'libopus',
            '-b:a', '48k',
            '-ac', '1',
            '-ar', '48000',
            '-avoid_negative_ts', 'make_zero',
            outPath
        ]);
        return await fs.readFile(outPath);
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

module.exports = { audioBufferToOpusPtt };
