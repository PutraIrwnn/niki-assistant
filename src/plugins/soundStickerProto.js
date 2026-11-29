const protobuf = require('protobufjs/minimal');
const { proto } = require('@whiskeysockets/baileys');

const HOOK_INSTALLED = Symbol.for('niki.soundStickerProtoHookInstalled');
const pendingAudioStickers = new Map();
const embeddedAudios = new WeakMap();

/**
 * Collect length-delimited (wireType 2) field payloads matching targetFieldNo.
 * @param {Uint8Array} buf
 * @param {number} targetFieldNo
 * @returns {Uint8Array[]}
 */
function readLengthDelimitedFields(buf, targetFieldNo) {
    const results = [];
    const reader = protobuf.Reader.create(buf);
    while (reader.pos < reader.len) {
        const tag = reader.uint32();
        const fieldNo = tag >>> 3;
        const wireType = tag & 7;
        if (fieldNo === targetFieldNo && wireType === 2) {
            results.push(reader.bytes());
        } else {
            reader.skipType(wireType);
        }
    }
    return results;
}

/**
 * Extract embedded AudioMessage (field 26) from a tag-134 FutureProofMessage payload.
 * @param {Uint8Array} futureProofBytes
 * @returns {object|null}
 */
function extractEmbeddedAudioFromTag134(futureProofBytes) {
    try {
        for (const innerBytes of readLengthDelimitedFields(futureProofBytes, 1)) {
            for (const stickerBytes of readLengthDelimitedFields(innerBytes, 26)) {
                for (const audioBytes of readLengthDelimitedFields(stickerBytes, 26)) {
                    return proto.Message.AudioMessage.decode(audioBytes);
                }
            }
        }
    } catch {
        // Ignore malformed optional embedded audio
    }
    return null;
}

/**
 * Unwrap tag-134 sound sticker payload into a StickerMessage and record its embedded audio.
 * @param {Uint8Array} rawBytes
 * @returns {object|null}
 */
function extractStickerFromTag134(rawBytes) {
    for (const futureProofBytes of readLengthDelimitedFields(rawBytes, 134)) {
        const fp = proto.Message.FutureProofMessage.decode(futureProofBytes);
        if (fp?.message?.stickerMessage) {
            const audioMsg = extractEmbeddedAudioFromTag134(futureProofBytes);
            if (audioMsg) {
                embeddedAudios.set(fp.message.stickerMessage, audioMsg);
            }
            return fp.message.stickerMessage;
        }
    }
    return null;
}

/**
 * Install idempotent encode/decode hooks on Baileys proto.Message for WhatsApp Sound Stickers (tag 134).
 */
function installSoundStickerProtoHooks() {
    if (proto.Message[HOOK_INSTALLED]) return;
    proto.Message[HOOK_INSTALLED] = true;

    const origEncode = proto.Message.encode.bind(proto.Message);
    proto.Message.encode = function encodeWithSoundSticker(message, writer) {
        const sha = message?.stickerMessage?.fileSha256;
        const key = sha ? Buffer.from(sha).toString('base64') : null;

        if (key && pendingAudioStickers.has(key)) {
            const audioMsg = pendingAudioStickers.get(key);
            const w = writer || protobuf.Writer.create();

            const stickerBuf = proto.Message.StickerMessage.encode(message.stickerMessage).finish();
            const audioBuf = proto.Message.AudioMessage.encode(audioMsg).finish();

            // WhatsApp Sound Sticker wire layout: Message.134 -> FutureProofMessage.1 -> StickerMessage.26 + field 24=0 + AudioMessage.26
            const stickerWithAudio = Buffer.concat([
                stickerBuf,
                protobuf.Writer.create().uint32((24 << 3) | 0).uint32(0).finish(),
                protobuf.Writer.create().uint32((26 << 3) | 2).bytes(audioBuf).finish()
            ]);

            const innerMessage = protobuf.Writer.create()
                .uint32((26 << 3) | 2)
                .bytes(stickerWithAudio)
                .finish();

            const futureProof = protobuf.Writer.create()
                .uint32((1 << 3) | 2)
                .bytes(innerMessage)
                .finish();

            w.uint32((134 << 3) | 2).bytes(futureProof);

            const rest = { ...message };
            delete rest.stickerMessage;
            origEncode(rest, w);

            return w;
        }

        return origEncode(message, writer);
    };

    const origDecode = proto.Message.decode.bind(proto.Message);
    proto.Message.decode = function decodeWithSoundSticker(reader, length, endTag) {
        let rawBytes = null;
        let startPos = 0;

        if (reader instanceof Uint8Array) {
            rawBytes = length === undefined ? reader : reader.subarray(0, length);
        } else if (reader && reader.buf instanceof Uint8Array) {
            startPos = reader.pos;
        }

        const decoded = origDecode(reader, length, endTag);

        if (!decoded.stickerMessage) {
            if (!rawBytes && reader && reader.buf instanceof Uint8Array) {
                rawBytes = reader.buf.subarray(startPos, reader.pos);
            }
            if (rawBytes && rawBytes.length > 0) {
                try {
                    const sticker = extractStickerFromTag134(rawBytes);
                    if (sticker) {
                        decoded.stickerMessage = sticker;
                    }
                } catch {
                    // Ignore unknown tag-134 payloads that do not match sound sticker layout
                }
            }
        }

        return decoded;
    };
}

function registerPendingAudioSticker(sha256B64, audioMessage) {
    pendingAudioStickers.set(sha256B64, audioMessage);
}

function clearPendingAudioSticker(sha256B64) {
    pendingAudioStickers.delete(sha256B64);
}

function getEmbeddedStickerAudio(stickerMessage) {
    return stickerMessage ? embeddedAudios.get(stickerMessage) || null : null;
}

module.exports = {
    installSoundStickerProtoHooks,
    registerPendingAudioSticker,
    clearPendingAudioSticker,
    getEmbeddedStickerAudio
};
