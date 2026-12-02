/**
 * GeminiClient: Wrapper around @google/genai with model fallback, retry backoff,
 * function calling support, and inline vs Files API multimodal handling.
 */

const {
    GoogleGenAI,
    createPartFromBase64,
    createPartFromUri
} = require('@google/genai');

const DEFAULT_MODELS = [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite'
];
const INLINE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_REQUEST_TIMEOUT_MS = 12000;
const DEFAULT_MEDIA_TIMEOUT_MS = 30000;
const DEFAULT_COOLDOWN_MS = 60 * 1000;

function isTransientNetworkError(err) {
    if (!err) return false;
    const text = `${err.message || ''} ${err.code || ''} ${err?.cause?.code || ''}`;
    return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR|network/i.test(text);
}

function isAbortOrTimeoutError(err) {
    if (!err) return false;
    return err.name === 'AbortError' || err.name === 'TimeoutError' || /aborted|timed out|timeout/i.test(String(err.message || ''));
}

function getErrorStatus(err) {
    if (!err) return null;
    const direct = err.status || err.statusCode || err.code || err?.error?.code;
    if (typeof direct === 'number') return direct;
    const msg = String(err.message || '');
    if (/\b503\b|UNAVAILABLE/i.test(msg)) return 503;
    if (/\b500\b|INTERNAL/i.test(msg)) return 500;
    if (/\b429\b|RESOURCE_EXHAUSTED|QUOTA/i.test(msg)) return 429;
    if (/\b404\b|NOT_FOUND/i.test(msg)) return 404;
    return null;
}

function extractText(response) {
    if (!response) return '';
    if (typeof response.text === 'string') return response.text;
    const parts = response.candidates?.[0]?.content?.parts || [];
    return parts.filter(p => typeof p.text === 'string').map(p => p.text).join('');
}

function extractFunctionCalls(response) {
    if (!response) return [];
    if (Array.isArray(response.functionCalls) && response.functionCalls.length > 0) {
        return response.functionCalls;
    }
    const parts = response.candidates?.[0]?.content?.parts || [];
    return parts.filter(p => p.functionCall).map(p => p.functionCall);
}

class GeminiClient {
    /**
     * @param {Object} [options]
     * @param {string} [options.apiKey]
     * @param {string[]} [options.models]
     * @param {Object} [options.aiClient] - Injectable GoogleGenAI instance for tests
     * @param {Function} [options.sleep] - Injectable sleep(ms) for tests
     * @param {number} [options.maxTransientRetries=1]
     * @param {number} [options.baseBackoffMs=500]
     */
    constructor(options = {}) {
        const apiKey = options.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
        const envModels = typeof process.env.GEMINI_MODELS === 'string'
            ? process.env.GEMINI_MODELS.split(',').map(s => s.trim()).filter(Boolean)
            : [];
        this.models = Array.isArray(options.models) && options.models.length > 0
            ? options.models
            : (envModels.length > 0 ? envModels : DEFAULT_MODELS);
        this.apiKey = apiKey;
        this.ai = options.aiClient || new GoogleGenAI({ apiKey });
        this.fetchImpl = options.fetchImpl || globalThis.fetch;
        this.sleep = options.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
        this.maxTransientRetries = options.maxTransientRetries !== undefined ? options.maxTransientRetries : 1;
        this.baseBackoffMs = options.baseBackoffMs !== undefined ? options.baseBackoffMs : 250;
        this.requestTimeoutMs = options.requestTimeoutMs !== undefined ? options.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
        this.cooldownMs = options.cooldownMs !== undefined ? options.cooldownMs : DEFAULT_COOLDOWN_MS;
        this.thinkingLevel = options.thinkingLevel !== undefined ? options.thinkingLevel : 'low';
        this.modelCooldownUntil = new Map();
    }

    _getOrderedModels(nowMs = Date.now()) {
        const ready = [];
        const cooled = [];
        for (const model of this.models) {
            const until = this.modelCooldownUntil.get(model) || 0;
            if (until > nowMs) cooled.push(model);
            else ready.push(model);
        }
        return ready.length > 0 ? [...ready, ...cooled] : [...this.models];
    }

    _markCooldown(model, nowMs = Date.now()) {
        if (this.cooldownMs > 0) {
            this.modelCooldownUntil.set(model, nowMs + this.cooldownMs);
        }
    }

    async _generateWithTimeout(req, timeoutMs) {
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            return await this.ai.models.generateContent(req);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`Gemini request timed out after ${timeoutMs}ms`)), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        const config = { ...(req.config || {}), abortSignal: controller.signal };
        try {
            return await Promise.race([
                this.ai.models.generateContent({ ...req, config }),
                new Promise((_, reject) => {
                    controller.signal.addEventListener('abort', () => {
                        const err = new Error(`Gemini request timed out after ${timeoutMs}ms`);
                        err.name = 'AbortError';
                        reject(err);
                    }, { once: true });
                })
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Executes generateContent across models with fast failover on 503/429/timeout
     * and single retry backoff on transient 500/network blips.
     * @param {Object} params
     * @returns {Promise<Object>}
     * @private
     */
    async _callWithFallback({ contents, config, timeoutMs = this.requestTimeoutMs }) {
        let lastError = null;
        const candidates = this._getOrderedModels();

        for (const model of candidates) {
            let attempt = 0;
            while (attempt <= this.maxTransientRetries) {
                try {
                    const req = { model, contents };
                    if (config && Object.keys(config).length > 0) {
                        req.config = config;
                    }
                    return await this._generateWithTimeout(req, timeoutMs);
                } catch (err) {
                    lastError = err;
                    const status = getErrorStatus(err);
                    const timedOut = isAbortOrTimeoutError(err);
                    const retryable = !timedOut && (status === 500 || status === 503 || isTransientNetworkError(err));

                    if (retryable && attempt < this.maxTransientRetries) {
                        const delay = this.baseBackoffMs * Math.pow(2, attempt);
                        await this.sleep(delay);
                        attempt++;
                        continue;
                    }

                    if (status === 503 || status === 429 || timedOut || status === 404 || retryable) {
                        if (status === 503 || status === 429 || timedOut) {
                            this._markCooldown(model);
                        }
                        break; // fail over immediately to next model
                    }

                    throw err;
                }
            }
        }

        throw lastError || new Error('All Gemini models failed');
    }

    /**
     * Generates a single model turn (text and/or functionCalls)
     * @param {Object} params
     * @returns {Promise<{ text: string, functionCalls: Array, rawContent: Object|null, response: Object }>}
     */
    async generateTurn({ systemInstruction, contents, tools, toolConfig, timeoutMs } = {}) {
        const config = {};
        if (systemInstruction) config.systemInstruction = systemInstruction;
        if (tools && tools.length > 0) config.tools = tools;
        if (toolConfig) config.toolConfig = toolConfig;
        if (this.thinkingLevel) {
            config.thinkingConfig = { thinkingLevel: this.thinkingLevel };
        }

        const hasInlineMedia = Array.isArray(contents) && contents.some(
            c => Array.isArray(c?.parts) && c.parts.some(p => p?.inlineData || p?.fileData)
        );
        const effectiveTimeout = timeoutMs ?? (hasInlineMedia ? DEFAULT_MEDIA_TIMEOUT_MS : this.requestTimeoutMs);

        const response = await this._callWithFallback({ contents, config, timeoutMs: effectiveTimeout });
        return {
            text: extractText(response),
            functionCalls: extractFunctionCalls(response),
            rawContent: response.candidates?.[0]?.content || null,
            response
        };
    }

    /**
     * Builds a Gemini Part from a buffer using inlineData (<=10MB) or Files API (>10MB).
     * Returns { part, uploadedFile }. Caller must clean up uploadedFile if present.
     * @param {Buffer} buffer
     * @param {string} mimeType
     * @param {string} [displayName]
     * @returns {Promise<{ part: Object, uploadedFile: Object|null }>}
     */
    async prepareMediaPart(buffer, mimeType, displayName = 'material') {
        if (!buffer || !Buffer.isBuffer(buffer)) {
            throw new Error('Buffer is required for media processing');
        }
        const cleanMime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();

        if (buffer.length <= INLINE_MAX_BYTES) {
            return {
                part: createPartFromBase64(buffer.toString('base64'), cleanMime),
                uploadedFile: null
            };
        }

        const blob = new Blob([buffer], { type: cleanMime });
        let uploaded = await this.ai.files.upload({
            file: blob,
            config: { mimeType: cleanMime, displayName }
        });

        let polls = 0;
        while (uploaded?.state === 'PROCESSING' && typeof this.ai?.files?.get === 'function' && polls < 10) {
            await this.sleep(1500);
            uploaded = await this.ai.files.get({ name: uploaded.name });
            polls++;
        }
        if (uploaded?.state === 'FAILED') {
            throw new Error(`Gemini file processing failed for ${uploaded.name || displayName}`);
        }

        return {
            part: createPartFromUri(uploaded.uri, uploaded.mimeType || cleanMime),
            uploadedFile: uploaded
        };
    }

    /**
     * Cleans up an uploaded Gemini File API resource safely
     * @param {Object|null} uploadedFile
     */
    async cleanupUploadedFile(uploadedFile) {
        if (!uploadedFile || !uploadedFile.name || !this.ai?.files?.delete) return;
        try {
            await this.ai.files.delete({ name: uploadedFile.name });
        } catch {
            // Ignore cleanup failure
        }
    }

    /**
     * Summarizes or answers a prompt about a PDF/image buffer
     * @param {Object} params
     * @returns {Promise<{ text: string, functionCalls: Array, rawContent: Object|null, response: Object }>}
     */
    async summarizeMedia({ buffer, mimeType, prompt, systemInstruction, displayName } = {}) {
        const { part, uploadedFile } = await this.prepareMediaPart(buffer, mimeType, displayName);
        try {
            return await this.generateTurn({
                systemInstruction,
                contents: [
                    {
                        role: 'user',
                        parts: [part, { text: prompt || 'Ringkas isi dokumen ini dengan jelas dan terstruktur.' }]
                    }
                ]
            });
        } finally {
            await this.cleanupUploadedFile(uploadedFile);
        }
    }

    /**
     * Runs a live web search via Gemini Google Search grounding.
     * @param {string} query
     * @returns {Promise<{ summary: string, sources: Array<{ title: string, url: string }> }>}
     */
    async searchWeb(query) {
        const cleanQuery = String(query || '').trim();
        if (!cleanQuery) {
            return { summary: '', sources: [] };
        }
        const response = await this._callWithFallback({
            contents: [{
                role: 'user',
                parts: [{ text: `Carikan informasi faktual terbaru untuk: ${cleanQuery}. Jawab ringkas dalam Bahasa Indonesia tanpa markdown.` }]
            }],
            config: {
                tools: [{ googleSearch: {} }]
            }
        });
        const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        const sources = chunks
            .map(c => c?.web)
            .filter(w => w && w.uri)
            .map(w => ({ title: w.title || w.uri, url: w.uri }))
            .slice(0, 5);
        return {
            summary: extractText(response),
            sources
        };
    }

    /**
     * Synthesizes spoken audio (WAV buffer) from text using Gemini 3.8 TTS via Interactions API (v1beta).
     * @param {string} text
     * @param {Object} [options]
     * @returns {Promise<{ audioBuffer: Buffer, mimeType: string }>}
     */
    async synthesizeSpeech(text, {
        voiceName = process.env.GEMINI_TTS_VOICE || 'Kore',
        style = 'soft-spoken, warm, gentle and friendly Indonesian female personal assistant',
        model = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
        timeoutMs = DEFAULT_MEDIA_TIMEOUT_MS
    } = {}) {
        const cleanText = String(text || '').trim();
        if (!cleanText) {
            throw new Error('Teks untuk TTS tidak boleh kosong.');
        }

        const payload = {
            model,
            input: [{
                type: 'user_input',
                content: [{
                    type: 'text',
                    text: cleanText.slice(0, 1500),
                    annotations: [{
                        type: 'speech_metadata',
                        style
                    }]
                }]
            }],
            response_format: { type: 'audio' },
            generation_config: {
                speech_config: [{ voice: voiceName }]
            }
        };

        let result = null;
        if (this.ai?.interactions && typeof this.ai.interactions.create === 'function' && this.ai.__isMockInteractions) {
            result = await this.ai.interactions.create(payload);
        } else {
            if (!this.apiKey) {
                throw new Error('GEMINI_API_KEY belum dikonfigurasi untuk TTS.');
            }
            if (typeof this.fetchImpl !== 'function') {
                throw new Error('Fetch tidak tersedia untuk Gemini TTS.');
            }
            const res = await this.fetchImpl('https://generativelanguage.googleapis.com/v1beta/interactions', {
                method: 'POST',
                headers: {
                    'x-goog-api-key': this.apiKey,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(timeoutMs)
            });
            if (!res.ok) {
                const errText = await res.text().catch(() => '');
                throw new Error(`Gemini TTS HTTP ${res.status}: ${errText.slice(0, 200)}`);
            }
            result = await res.json();
        }

        let b64 = result?.output_audio?.data || null;
        let mimeType = result?.output_audio?.mime_type || 'audio/wav';

        const extractAudioFromList = (list) => {
            if (!Array.isArray(list)) return null;
            for (let i = list.length - 1; i >= 0; i--) {
                const item = list[i];
                if (item?.type === 'audio' && item?.data) return item;
                if (Array.isArray(item?.content)) {
                    const nested = [...item.content].reverse().find(c => c?.type === 'audio' && c?.data);
                    if (nested) return nested;
                }
            }
            return null;
        };

        if (!b64) {
            const audioBlock = extractAudioFromList(result?.outputs) || extractAudioFromList(result?.steps);
            if (audioBlock) {
                b64 = audioBlock.data;
                mimeType = audioBlock.mime_type || mimeType;
            }
        }

        if (!b64) {
            throw new Error('Gemini TTS tidak mengembalikan data audio.');
        }

        return {
            audioBuffer: Buffer.from(b64, 'base64'),
            mimeType
        };
    }
}

module.exports = GeminiClient;
module.exports.INLINE_MAX_BYTES = INLINE_MAX_BYTES;
module.exports.DEFAULT_MODELS = DEFAULT_MODELS;
