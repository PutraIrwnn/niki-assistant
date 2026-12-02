/**
 * NikiOrchestrator: Central brain for Niki Personal Assistant.
 * Coordinates @google/genai tool calling, 2-phase confirmation gates (pending_actions),
 * swipe-reply reminder context, multimodal material handling, and chat history.
 */

const { createPartFromFunctionResponse } = require('@google/genai');
const defaultTimeUtil = require('./utils/time');
const { getGeminiTools, getToolDeclarations } = require('./ai/nikiTools');

const { readWebpageSummary } = require('./utils/webReader');
const { performWebSearch } = require('./utils/webSearch');
const { audioBufferToOpusPtt } = require('./utils/ttsAudio');

const AFFIRMATIVE_RE = /^(ya+|i+ya+|gas+|lanjut+|lanjutkan|oke+|ok+|bener+|betul+|setuju+|sip+|siap+|yoi+|yap+|yup+|boleh+|acc+|eksekusi|pasang|hapus aja|ubah aja)\b/i;
const AFFIRMATIVE_NEGATION_RE = /\b(gak\s+jadi|ga\s+jadi|nggak\s+jadi|enggak\s+jadi|tidak\s+jadi|batal|cancel|jangan)\b/i;
const AFFIRMATIVE_EDIT_RE = /\b(ubah(?!\s+aja\b)|ganti(?!\s+aja\b)|revisi|pindah|ralat|tapi|kecuali|bukan)\b/i;
const SUMMARY_INTENT_RE = /(rangkum|ringkas|baca|isi|jelasin|summarize|summary)/i;
const FOLLOWUP_MEDIA_RE = /(file|pdf|dokumen|surat|gambar|foto|screenshot|\bss\b|lampiran|materi|isi|rangkum|ringkas|baca|jelasin|jelaskan|pelajari|diskusi|maksud|artinya|apaan|apa\s+itu|apa\s+tuh|itu\s+apa|ini\s+apa|tadi|barusan|di\s+atas|simpan|simpen|vault|catat|deadline)/i;
const EXPLICIT_MEDIA_REF_RE = /\b(file|pdf|dokumen|surat|lampiran|gambar|foto|screenshot)\b/i;
const VOICE_REPLY_RE = /\b(balas|jawab|ngomong|kirim|baca|jelasin|suarain|vn-in)\b.*\b(suara|voice\s*note|\bvn\b|audio)\b/i;
const DAY_NAMES_ID = ['', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
const RECENT_MEDIA_TTL_MS = 15 * 60 * 1000;
const RECENT_MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const GUEST_BASE_TOOLS = new Set(['get_weather', 'web_search', 'fetch_webpage_info', 'run_utility_command']);
const GUEST_SCHEDULE_TOOLS = new Set(['get_schedule', 'list_courses']);
const CORE_SELF_UPGRADE_TOOLS = new Set([
    'inspect_codebase',
    'request_core_patch',
    'request_npm_install',
    'list_patch_backups',
    'request_rollback_patch'
]);

function deriveDaypartFromTimeStr(timeStr) {
    const hour = Number(String(timeStr || '').split(':')[0]);
    if (!Number.isFinite(hour)) return 'siang';
    if (hour >= 4 && hour < 11) return 'pagi';
    if (hour >= 11 && hour < 15) return 'siang';
    if (hour >= 15 && hour < 18) return 'sore';
    return 'malam';
}

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesCourseTerm(lowerText, term) {
    if (!term) return false;
    const clean = String(term).trim().toLowerCase();
    if (!clean) return false;
    if (clean.length <= 3) {
        return new RegExp(`\\b${escapeRegex(clean)}\\b`, 'i').test(lowerText);
    }
    return lowerText.includes(clean);
}

function normalizeToolResponse(toolOutput) {
    if (toolOutput && typeof toolOutput === 'object' && !Array.isArray(toolOutput) && !Buffer.isBuffer(toolOutput)) {
        return toolOutput;
    }
    if (Array.isArray(toolOutput)) {
        return { result: toolOutput };
    }
    return {
        result: toolOutput ?? null,
        ok: toolOutput !== null && toolOutput !== undefined
    };
}

function pickDefined(obj, keys) {
    const out = {};
    for (const k of keys) {
        if (obj[k] !== undefined) {
            out[k] = obj[k];
        }
    }
    return out;
}

class NikiOrchestrator {
    /**
     * @param {Object} deps
     */
    constructor({
        geminiClient,
        pendingRepo,
        historyRepo,
        courseService,
        taskService,
        noteService,
        attendanceService,
        materialVaultService,
        reminderService = null,
        memoryService = null,
        expenseService = null,
        weatherService = null,
        skillManagerService = null,
        selfUpgradeService = null,
        accessControlService = null,
        primaryInboxMonitor = null,
        focusTimerService = null,
        weeklyRecapService = null,
        googleCalendarService = null,
        ttsConverter = audioBufferToOpusPtt,
        timeUtil = defaultTimeUtil,
        maxToolRounds = 8,
        historyLimit = 12,
        pendingTtlMinutes = 5
    } = {}) {
        this.geminiClient = geminiClient;
        this.pendingRepo = pendingRepo;
        this.historyRepo = historyRepo;
        this.courseService = courseService;
        this.taskService = taskService;
        this.noteService = noteService;
        this.attendanceService = attendanceService;
        this.materialVaultService = materialVaultService;
        this.reminderService = reminderService;
        this.memoryService = memoryService;
        this.expenseService = expenseService;
        this.weatherService = weatherService;
        this.skillManagerService = skillManagerService;
        this.selfUpgradeService = selfUpgradeService;
        this.accessControlService = accessControlService;
        this.primaryInboxMonitor = primaryInboxMonitor;
        this.focusTimerService = focusTimerService;
        this.weeklyRecapService = weeklyRecapService;
        this.googleCalendarService = googleCalendarService;
        this.ttsConverter = ttsConverter;
        this.timeUtil = timeUtil;
        this.maxToolRounds = maxToolRounds;
        this.historyLimit = historyLimit;
        this.pendingTtlMinutes = pendingTtlMinutes;
        this.webReader = (arguments[0] && arguments[0].webReader) || readWebpageSummary;
        this.webSearcher = (arguments[0] && arguments[0].webSearcher) || performWebSearch;
        this.recentMediaByChat = new Map();
    }

    _rememberRecentMedia(chatJid, media) {
        if (!chatJid || !media || !Buffer.isBuffer(media.buffer)) return;
        const mime = String(media.mimeType || media.mimetype || '').split(';')[0].trim().toLowerCase();
        if ((mime === 'application/pdf' || mime.startsWith('image/')) && media.buffer.length <= RECENT_MEDIA_MAX_BYTES) {
            this.recentMediaByChat.set(chatJid, { media, savedAt: Date.now() });
        }
    }

    _getRecentMedia(chatJid) {
        const entry = this.recentMediaByChat.get(chatJid);
        if (!entry) return null;
        if (Date.now() - entry.savedAt > RECENT_MEDIA_TTL_MS) {
            this.recentMediaByChat.delete(chatJid);
            return null;
        }
        return entry;
    }

    _shouldReuseRecentMedia(userText, quotedText) {
        if (!userText) return false;
        if (quotedText && !EXPLICIT_MEDIA_REF_RE.test(userText)) return false;
        return FOLLOWUP_MEDIA_RE.test(userText);
    }

    /**
     * Handles a single incoming user turn from WhatsApp
     * @param {Object} input
     * @param {string} input.chatJid
     * @param {string} [input.text]
     * @param {string} [input.quotedStanzaId]
     * @param {Object} [input.media] - { buffer, mimeType|mimetype, fileName|filename|originalFilename }
     * @param {string} [input.waMessageId]
     * @returns {Promise<{ text: string, attachments?: Array<{ buffer: Buffer, fileName: string, mimetype: string }> }>}
     */
    async hasActivePending(chatJid) {
        if (!chatJid || !this.pendingRepo || typeof this.pendingRepo.findActive !== 'function') {
            return false;
        }
        try {
            const active = await this.pendingRepo.findActive(chatJid, this.timeUtil.getNowWib());
            return Boolean(active);
        } catch {
            return false;
        }
    }

    _getAllowedGuestTools(guestProfile) {
        const allowed = new Set(GUEST_BASE_TOOLS);
        if (guestProfile?.canViewSchedule) {
            for (const toolName of GUEST_SCHEDULE_TOOLS) {
                allowed.add(toolName);
            }
        }
        return allowed;
    }

    async handleUserTurn({
        chatJid,
        text = '',
        quotedStanzaId = null,
        quotedText = null,
        isForwarded = false,
        isGroup = false,
        mediaSummary = [],
        media = null,
        runUtilityCommand = null,
        senderRole = 'owner',
        guestProfile = null,
        waMessageId = null
    } = {}) {
        const now = this.timeUtil.getNowWib();
        const userText = typeof text === 'string' ? text.trim() : '';
        const isGuest = senderRole === 'guest';

        // 1. Check 2-phase confirmation gate first (owner only)
        const activePending = !isGuest && this.pendingRepo && typeof this.pendingRepo.findActive === 'function'
            ? await this.pendingRepo.findActive(chatJid, now)
            : null;
        let cancelledPendingAction = null;

        if (activePending) {
            if (AFFIRMATIVE_RE.test(userText) && !AFFIRMATIVE_NEGATION_RE.test(userText) && !AFFIRMATIVE_EDIT_RE.test(userText)) {
                await this._appendHistory(chatJid, 'user', userText || '[konfirmasi]', waMessageId);
                let resultText;
                try {
                    resultText = await this._executeConfirmedAction(activePending);
                    await this.pendingRepo.resolve(activePending.id, 'confirmed');
                } catch (err) {
                    await this.pendingRepo.resolve(activePending.id, 'cancelled');
                    resultText = `Waduh, aksinya gagal dijalankan (${err.message || 'terjadi kesalahan'}). Aksi pending dibatalkan ya.`;
                }
                await this._appendHistory(chatJid, 'model', resultText);
                return { text: resultText };
            }
            await this.pendingRepo.resolve(activePending.id, 'cancelled');
            let parsedPayload = activePending.payload || null;
            if (typeof parsedPayload === 'string') {
                try {
                    parsedPayload = JSON.parse(parsedPayload);
                } catch {
                    parsedPayload = null;
                }
            }
            if (activePending.action_type === 'save_inbox_item' && parsedPayload?.capture_id && this.primaryInboxMonitor?.dismissCapturedItem) {
                await this.primaryInboxMonitor.dismissCapturedItem(parsedPayload.capture_id).catch(() => {});
            }
            cancelledPendingAction = {
                actionType: activePending.action_type,
                summary: activePending.summary || '',
                payload: parsedPayload
            };
        }

        // 2. Handle non-AI-readable media (e.g. .pptx, .docx) directly without sending binary to Gemini
        if (media && Buffer.isBuffer(media.buffer)) {
            const mimeType = media.mimeType || media.mimetype || 'application/octet-stream';
            const cleanMime = String(mimeType).split(';')[0].trim().toLowerCase();
            const isAudio = cleanMime.startsWith('audio/');
            const canRead = isAudio || (this.materialVaultService?.canAiRead
                ? this.materialVaultService.canAiRead(mimeType)
                : (cleanMime === 'application/pdf' || cleanMime.startsWith('image/')));

            if (!canRead) {
                const fileName = media.fileName || media.filename || media.originalFilename || 'dokumen.bin';
                await this._appendHistory(chatJid, 'user', userText || `[Kirim file: ${fileName}]`, waMessageId);
                const replyText = isGuest
                    ? 'Maaf ya, untuk sementara aku cuma bisa baca file PDF, gambar, atau voice note aja.'
                    : await this._handleUnsupportedMedia({ media, fileName, mimeType, userText });
                await this._appendHistory(chatJid, 'model', replyText);
                return { text: replyText };
            }
        }

        // 3. Load recent history & build prompt context
        const recentHistory = this.historyRepo && typeof this.historyRepo.listRecent === 'function'
            ? await this.historyRepo.listRecent(chatJid, this.historyLimit)
            : [];

        const contextSnapshot = await this._buildContextSnapshot({ now, quotedStanzaId, isGuest, guestProfile });
        const systemInstruction = isGuest
            ? this._buildGuestSystemInstruction(contextSnapshot, guestProfile)
            : this._buildSystemInstruction(contextSnapshot);

        const contents = recentHistory.map(m => {
            const rawText = String(m.message || '');
            let msgText = rawText;
            if (m.created_at && typeof this.timeUtil?.formatTimeWib === 'function') {
                const msgDate = m.created_at instanceof Date ? m.created_at : new Date(m.created_at);
                if (!Number.isNaN(msgDate.getTime())) {
                    const msgTime = this.timeUtil.formatTimeWib(msgDate);
                    msgText = `[${msgTime} WIB] ${rawText}`;
                }
            }
            return {
                role: m.role === 'model' ? 'model' : 'user',
                parts: [{ text: msgText }]
            };
        });

        let uploadedFile = null;
        let reusedRecentMedia = false;
        if (media && Buffer.isBuffer(media.buffer)) {
            this._rememberRecentMedia(chatJid, media);
        } else if (this._shouldReuseRecentMedia(userText, quotedText)) {
            const recent = this._getRecentMedia(chatJid);
            if (recent) {
                media = recent.media;
                reusedRecentMedia = true;
            }
        }

        const currentParts = [];

        if (media && Buffer.isBuffer(media.buffer)) {
            const mimeType = media.mimeType || media.mimetype || 'application/octet-stream';
            const fileName = media.fileName || media.filename || media.originalFilename || 'attachment';
            if (typeof this.geminiClient?.prepareMediaPart === 'function') {
                const prepared = await this.geminiClient.prepareMediaPart(media.buffer, mimeType, fileName);
                currentParts.push(prepared.part);
                uploadedFile = prepared.uploadedFile;
            } else {
                currentParts.push({
                    inlineData: {
                        data: media.buffer.toString('base64'),
                        mimeType: String(mimeType).split(';')[0].trim().toLowerCase()
                    }
                });
            }
        }

        const isAudioInput = Boolean(
            media && Buffer.isBuffer(media.buffer) &&
            String(media.mimeType || media.mimetype || '').trim().toLowerCase().startsWith('audio/')
        );
        const promptText = userText || (media
            ? (isAudioInput
                ? 'User mengirim voice note / pesan suara. Dengarkan dengan teliti, pahami maksud/perintahnya, dan langsung jalankan tool yang sesuai atau jawab dengan lembut.'
                : `User mengirim file ${media.fileName || media.filename || 'lampiran'}.`)
            : '');
        const contextLines = [
            `[Waktu sekarang: ${contextSnapshot.dayName}, ${contextSnapshot.todayStr} pukul ${contextSnapshot.timeStr} WIB (${contextSnapshot.daypart})]`
        ];
        if (contextSnapshot.quotedReminder) {
            contextLines.push(`[Quoted Reminder Context: ${JSON.stringify(contextSnapshot.quotedReminder)}]`);
        }
        if (cancelledPendingAction) {
            contextLines.push(`[Aksi konfirmasi pending yang barusan dilewati/ditolak user: ${JSON.stringify(cancelledPendingAction)}]`);
        }
        if (quotedText) {
            contextLines.push(`[Pesan yang di-reply user: ${JSON.stringify(quotedText)}]`);
        }
        if (isForwarded) {
            contextLines.push('[Info pesan: Pesan ini merupakan terusan (forward) dari orang lain.]');
        }
        if (isGroup) {
            contextLines.push('[Konteks chat: grup WhatsApp (hanya merespons owner)]');
        }
        if (Array.isArray(mediaSummary) && mediaSummary.length > 0) {
            contextLines.push(`[Media pada pesan/reply: ${mediaSummary.join(', ')}]`);
        }
        if (reusedRecentMedia && media) {
            contextLines.push(`[Konteks lampiran terbaru yang baru dikirim user: ${media.fileName || media.filename || 'lampiran'}]`);
        }
        const contextPrefix = contextLines.length ? `${contextLines.join('\n')}\n` : '';
        currentParts.push({ text: `${contextPrefix}${promptText}` });

        contents.push({ role: 'user', parts: currentParts });
        await this._appendHistory(chatJid, 'user', promptText, waMessageId);

        // 4. Tool-calling loop (bounded by maxToolRounds)
        const attachments = [];
        const imageAttachments = [];
        const voiceState = { requested: false, style: '' };
        let finalText = '';

        const allowedGuestTools = isGuest ? this._getAllowedGuestTools(guestProfile) : null;

        try {
            for (let round = 0; round < this.maxToolRounds; round++) {
                let tools;
                if (isGuest) {
                    const filteredDecls = getToolDeclarations().filter(d => allowedGuestTools.has(d.name));
                    tools = [{ functionDeclarations: filteredDecls }];
                } else {
                    const dynamicDecls = this.skillManagerService?.getDynamicToolDeclarations
                        ? await this.skillManagerService.getDynamicToolDeclarations()
                        : [];
                    let ownerDecls = getToolDeclarations(dynamicDecls);
                    if (!this.selfUpgradeService) {
                        ownerDecls = ownerDecls.filter(d => !CORE_SELF_UPGRADE_TOOLS.has(d.name));
                    }
                    tools = [{ functionDeclarations: ownerDecls }];
                }
                const turn = await this.geminiClient.generateTurn({
                    systemInstruction,
                    contents,
                    tools
                });

                const functionCalls = Array.isArray(turn.functionCalls) ? turn.functionCalls : [];
                if (functionCalls.length === 0) {
                    finalText = (turn.text || '').trim() || 'Oke, beres!';
                    break;
                }

                const modelContent = turn.rawContent || {
                    role: 'model',
                    parts: functionCalls.map(fc => ({
                        functionCall: { name: fc.name, args: fc.args || {} }
                    }))
                };
                contents.push(modelContent);

                const responseParts = [];
                for (const fc of functionCalls) {
                    let toolOutput;
                    try {
                        toolOutput = await this._executeToolCall(fc, {
                            chatJid,
                            media,
                            attachments,
                            imageAttachments,
                            voiceState,
                            now,
                            runUtilityCommand,
                            senderRole: isGuest ? 'guest' : 'owner',
                            guestProfile
                        });
                    } catch (err) {
                        toolOutput = { error: err.message || 'Tool execution failed' };
                    }
                    responseParts.push(
                        createPartFromFunctionResponse(
                            fc.id ?? undefined,
                            fc.name,
                            normalizeToolResponse(toolOutput)
                        )
                    );
                }

                contents.push({ role: 'user', parts: responseParts });

                if (round === this.maxToolRounds - 1) {
                    finalText = 'Waduh, prosesnya kepanjangan nih. Coba ulangi dengan permintaan yang lebih spesifik ya!';
                }
            }
        } finally {
            if (uploadedFile && typeof this.geminiClient?.cleanupUploadedFile === 'function') {
                await this.geminiClient.cleanupUploadedFile(uploadedFile);
            }
        }

        let voiceBuffer = null;
        const wantsVoice = !isGuest && (voiceState.requested || VOICE_REPLY_RE.test(userText));
        if (wantsVoice && finalText && finalText !== '__SILENT__' && typeof this.geminiClient?.synthesizeSpeech === 'function') {
            try {
                const ttsRes = await this.geminiClient.synthesizeSpeech(finalText, {
                    style: voiceState.style || ''
                });
                if (Buffer.isBuffer(ttsRes?.audioBuffer) && ttsRes.audioBuffer.length > 0) {
                    const ext = String(ttsRes.mimeType || '').includes('mpeg') ? 'mp3' : 'wav';
                    voiceBuffer = typeof this.ttsConverter === 'function'
                        ? await this.ttsConverter(ttsRes.audioBuffer, ext)
                        : ttsRes.audioBuffer;
                }
            } catch {
                voiceBuffer = null;
            }
        }

        await this._appendHistory(chatJid, 'model', finalText);
        const result = { text: finalText };
        if (attachments.length > 0) result.attachments = attachments;
        if (imageAttachments.length > 0) result.imageAttachments = imageAttachments;
        if (Buffer.isBuffer(voiceBuffer) && voiceBuffer.length > 0) result.voiceBuffer = voiceBuffer;
        return result;
    }

    async _appendHistory(chatJid, role, message, waMessageId = null) {
        if (!this.historyRepo || typeof this.historyRepo.append !== 'function') return;
        await this.historyRepo.append({
            chat_jid: chatJid,
            role,
            message: String(message || ''),
            wa_message_id: waMessageId
        });
    }

    async _handleUnsupportedMedia({ media, fileName, mimeType, userText }) {
        let matchedCourse = null;
        if (this.courseService?.courseRepo?.listCourses && userText) {
            const courses = await this.courseService.courseRepo.listCourses();
            const lower = userText.toLowerCase();
            matchedCourse = courses.find(c =>
                matchesCourseTerm(lower, c.name) ||
                matchesCourseTerm(lower, c.alias)
            ) || null;
        }

        let saved = null;
        if (this.materialVaultService && typeof this.materialVaultService.saveMaterial === 'function') {
            saved = await this.materialVaultService.saveMaterial({
                buffer: media.buffer,
                originalFilename: fileName,
                mimeType,
                courseId: matchedCourse ? matchedCourse.id : null,
                courseSlug: matchedCourse ? (matchedCourse.alias || matchedCourse.name) : 'general'
            });
        }

        const savedInfo = saved ? `file ${fileName} (ID ${saved.id})` : `file ${fileName}`;
        if (SUMMARY_INTENT_RE.test(userText)) {
            return `Maaf ya, untuk sementara aku cuma bisa baca file PDF dan gambar aja buat dirangkum. Tapi ${savedInfo} udah aku simpen aman kok biar bisa aku kirim ulang kapan aja pas kamu butuh.${matchedCourse ? '' : ' Ini buat mata kuliah apa ya?'}`;
        }

        return `Oke, ${savedInfo} udah aku simpen ya biar nanti gampang dicari lagi.${matchedCourse ? ` Aku taruh di folder ${matchedCourse.name}.` : ' Ini untuk mata kuliah apa ya?'}`;
    }

    async _buildContextSnapshot({ now, quotedStanzaId, isGuest = false, guestProfile = null }) {
        const todayStr = this.timeUtil.formatDateWib(now);
        const timeStr = this.timeUtil.formatTimeWib(now);
        const dayNum = this.timeUtil.getDayOfWeekWib(now);
        const dayName = DAY_NAMES_ID[dayNum] || '';
        const daypart = typeof this.timeUtil?.getDaypartWib === 'function'
            ? this.timeUtil.getDaypartWib(now)
            : deriveDaypartFromTimeStr(timeStr);
        const weekCalendar = typeof this.timeUtil?.buildWeekCalendarWib === 'function'
            ? this.timeUtil.buildWeekCalendarWib(now)
            : null;

        if (isGuest) {
            const todaySchedule = guestProfile?.canViewSchedule && this.courseService?.getEffectiveScheduleForDate
                ? await this.courseService.getEffectiveScheduleForDate(todayStr).catch(() => [])
                : [];
            return {
                todayStr,
                timeStr,
                dayName,
                daypart,
                weekCalendar,
                todaySchedule,
                upcomingTasks: [],
                upcomingReminders: [],
                memories: [],
                quotedReminder: null,
                learnedSkills: []
            };
        }

        const [todaySchedule, upcomingTasks, upcomingReminders, memories, quotedReminder, learnedSkills, pendingInboxCaptures] = await Promise.all([
            this.courseService?.getEffectiveScheduleForDate
                ? this.courseService.getEffectiveScheduleForDate(todayStr).catch(() => [])
                : Promise.resolve([]),
            this.taskService?.getUpcomingTasks
                ? this.taskService.getUpcomingTasks(14).catch(() => [])
                : Promise.resolve([]),
            this.reminderService?.listUpcomingPending
                ? this.reminderService.listUpcomingPending(now, 20).catch(() => [])
                : Promise.resolve([]),
            this.memoryService?.getPromptSummary
                ? this.memoryService.getPromptSummary(30).catch(() => [])
                : Promise.resolve([]),
            quotedStanzaId && this.reminderService?.findByWaMessageId
                ? this.reminderService.findByWaMessageId(quotedStanzaId).catch(() => null)
                : Promise.resolve(null),
            this.skillManagerService?.getPromptSummaries
                ? this.skillManagerService.getPromptSummaries().catch(() => [])
                : Promise.resolve([]),
            this.primaryInboxMonitor?.listCaptures
                ? this.primaryInboxMonitor.listCaptures({ status: 'pending', limit: 3 }).catch(() => [])
                : Promise.resolve([])
        ]);

        return {
            todayStr,
            timeStr,
            dayName,
            daypart,
            weekCalendar,
            todaySchedule,
            upcomingTasks,
            upcomingReminders,
            memories,
            quotedReminder,
            learnedSkills,
            pendingInboxCaptures
        };
    }

    _buildGuestSystemInstruction(ctx, guestProfile) {
        const guestName = guestProfile?.name || 'kamu';
        const canSchedule = Boolean(guestProfile?.canViewSchedule);
        return [
            `Kamu Niki, asisten AI cewek yang soft-spoken, lembut, ramah, dan hangat di WhatsApp. Saat ini kamu sedang ngobrol dengan ${guestName}, tamu/partner yang sudah diberi izin akses Mode Partner oleh owner.`,
            `Waktu sekarang (WIB): ${ctx.dayName}, ${ctx.todayStr} pukul ${ctx.timeStr} WIB (${ctx.daypart}).`,
            ctx.weekCalendar?.thisWeekLine ? `Kalender minggu ini (Senin-Minggu WIB): ${ctx.weekCalendar.thisWeekLine}` : '',
            ctx.weekCalendar?.nextWeekLine ? `Kalender minggu depan (Senin-Minggu WIB): ${ctx.weekCalendar.nextWeekLine}` : '',
            canSchedule ? `Jadwal kuliah owner hari ini (read-only): ${JSON.stringify(ctx.todaySchedule || [])}` : '',
            'Aturan Mode Partner / Guest:',
            `- Sapa dan panggil lawan bicara dengan akrab dan sopan (panggil dirimu "aku", panggil user "${guestName}" atau "kamu").`,
            '- Kamu bisa bantu ngobrol, jawab pertanyaan umum, baca PDF/gambar/voice note yang dikirim di chat ini, cek cuaca kota mana pun (`get_weather`), cari info web (`web_search`), baca link (`fetch_webpage_info`), dan jalankan perintah utilitas bahasa natural (`run_utility_command`: bikin stiker `!s`/`!smute`, download TikTok/YouTube, `!imagine`, berita, kurs, harga emas, wiki).',
            canSchedule
                ? '- Kamu diizinkan melihat jadwal kuliah owner secara read-only lewat `get_schedule` atau `list_courses`, tapi DILARANG mengubahnya.'
                : '- Data pribadi owner (jadwal kuliah, tugas, catatan, pengeluaran, memori, file materi vault) serta perubahan kode server bersifat privat — jika ditanya atau diminta ubah, tolak dengan lembut dan sopan.',
            '- DILARANG pakai tanda bintang (*teks* / **teks**), garis bawah (_teks_), atau backtick (`). Tulis teks polos saja seperti chat WA biasa.'
        ].filter(Boolean).join('\n');
    }

    _buildSystemInstruction(ctx) {
        return [
            'Kamu Niki, asisten pribadi cewek yang soft-spoken, lembut, perhatian, hangat, dan akrab sama user di WhatsApp. Gaya ngobrolmu natural kayak asisten pribadi beneran yang nemenin keseharian kuliahnya — halus tapi gak kaku, ramah tapi gak lebay.',
            `Waktu sekarang (WIB): ${ctx.dayName}, ${ctx.todayStr} pukul ${ctx.timeStr} WIB (${ctx.daypart}).`,
            ctx.weekCalendar?.thisWeekLine ? `Kalender minggu ini (Senin-Minggu WIB): ${ctx.weekCalendar.thisWeekLine}` : '',
            ctx.weekCalendar?.nextWeekLine ? `Kalender minggu depan (Senin-Minggu WIB): ${ctx.weekCalendar.nextWeekLine}` : '',
            `Memori jangka panjang tentang user: ${JSON.stringify(ctx.memories || [])}`,
            `Jadwal kuliah hari ini: ${JSON.stringify(ctx.todaySchedule || [])}`,
            `Tugas aktif 14 hari ke depan: ${JSON.stringify(ctx.upcomingTasks || [])}`,
            `Pengingat/agenda aktif mendatang: ${JSON.stringify(ctx.upcomingReminders || [])}`,
            this.skillManagerService ? `Skill dinamis yang sudah dipelajari Niki: ${JSON.stringify(ctx.learnedSkills || [])}` : '',
            Array.isArray(ctx.pendingInboxCaptures) && ctx.pendingInboxCaptures.length > 0
                ? `Tangkapan WA utama yang baru ditawarkan ke user (pending): ${JSON.stringify(ctx.pendingInboxCaptures.map(c => ({ id: c.id, kind: c.kind, title: c.title, sender: c.senderName, deadlineAt: c.deadlineAt })))}`
                : '',
            ctx.quotedReminder ? `User me-reply pesan reminder ini: ${JSON.stringify(ctx.quotedReminder)}` : '',
            'Aturan penting:',
            '- Gunakan tools untuk membaca/mengubah data; jangan pernah mengarang jadwal, tugas, catatan, pengingat, pengeluaran, memori, atau isi file.',
            '- Memori jangka panjang hanyalah referensi pasif: DILARANG mengarang detail tambahan (jam, hari, kota, acara, atau kegiatan) yang tidak tertulis eksplisit di memori atau chat aktif, dan jangan menyinggung topik memori lama secara tiba-tiba jika tidak relevan dengan pesan user sekarang.',
            '- Jika user menolak atau mengomentari notifikasi WA utama / aksi pending yang barusan ditawarkan (misal "udah ikut jadi gaperlu dimasukin", "gak usah"), pahami langsung dari riwayat/konteks pending tersebut tanpa mengira topik lain, lalu konfirmasi singkat bahwa info tersebut gak jadi disimpan.',
            '- Selalu sesuaikan kesadaran waktu dan sapaanmu dengan waktu sekarang (' + `${ctx.timeStr} WIB - ${ctx.daypart}` + '). DILARANG menyuruh tidur, bilang "selamat malam", atau bilang "malam ini" jika waktu sekarang adalah pagi, siang, atau sore — bahkan saat user menanyakan jadwal besok.',
            '- Jika user menyebut nama hari atau minggu relatif ("hari Minggu minggu ini", "Kamis minggu ini", "Sabtu besok", "minggu depan hari Selasa", "Senin nanti") atau menanyakan tanggal suatu hari, WAJIB langsung lihat Kalender WIB di atas — JANGAN menyuruh user cek kalender sendiri. Langsung sebutkan tanggal pastinya secara natural (misal "Minggu, 22 November") dan isi tanggal YYYY-MM-DD yang tepat ke parameter tool. Jika hari pada minggu berjalan sudah lewat tapi konteksnya rencana ke depan, gunakan hari tersebut di minggu depan.',
            '- Saat user minta diingatkan urusan pribadi, agenda keluar, janji, rapat, atau hal di luar tugas kuliah (misal "ingetin gua jam 15.00 mau pergi ke coffee shop"), WAJIB panggil tool `create_reminder` agar benar-benar tersimpan di database dan dikirim otomatis oleh scheduler. Secara default pengingat dipasang 1 jam (60 menit) sebelum jam acara (contoh pergi jam 15:00 -> diingatkan jam 14:00 WIB) dan sebutkan jam pengingat yang terpasang.',
            '- JANGAN pernah bilang "nanti aku ingetin yaa" tanpa memanggil tool `create_reminder` atau `snooze_reminder` / `create_task`.',
            '- Jika user menyatakan tugas sudah selesai ("tugas ... udah selesai", "udah kelar", "udah beres", "tugas minggu ini udah selesai") atau melaporkan progress tugas, WAJIB langsung panggil `complete_task_or_reminder` (atau `update_task_progress` jika baru sebagian) dengan `task_id` dari daftar tugas atau `task_query` berisi judul/matkul — JANGAN gunakan `request_edit_task` hanya untuk menandai tugas selesai. Jika perlu melihat tugas yang lebih jauh atau seluruh tugas aktif, panggil `get_tasks` dengan `include_all_open: true`. Pastikan memeriksa `success` dari hasil tool sebelum bilang sudah ditandai selesai.',
            '- Jika user bercerita tentang preferensi, kebiasaan, fakta diri, kontak penting, atau minta diingat permanen ("inget ya...", "aku gak suka..."), panggil tool `remember_fact` supaya tersimpan di memori jangka panjang.',
            '- Jika user menyebut pengeluaran uang ("beli kopi 28rb", "bayar parkir 5000") atau mengirim foto struk belanja, panggil `log_expense`. Jika tanya rekap jajan/pengeluaran, panggil `get_expense_summary`.',
            '- Jika user bertanya hal terkini atau fakta umum di luar data lokal (berita, beasiswa, harga, info event tanpa URL), panggil `web_search`. Jika user bertanya cuaca, suhu, UV index, atau potensi hujan untuk kota mana pun (misal "cuaca Semarang", "hujan di Bandung gak?"), WAJIB panggil `get_weather` dengan parameter `city` sesuai kota yang ditanya (atau kosongkan `city` untuk Karawang). Jika user mengirim URL tertentu untuk dibaca, panggil `fetch_webpage_info`.',
            '- Perintah utilitas bahasa natural: Jika user secara santai minta bikin stiker (dari gambar/video/audio yang dikirim atau di-reply, misal "nik tolong bikin ini jadi stiker", "bikin stiker tanpa suara", "jadiin stiker pack X | Y"), download TikTok/YouTube, generate gambar (`!imagine`), cek harga emas, kurs, jadwal bola, berita, wiki, atau menu, WAJIB langsung panggil tool `run_utility_command` dengan perintah `!` yang sesuai (`!s`, `!smute`, `!tt <url>`, `!ytmp3 <url>`, `!ytmp4 <url>`, `!imagine <prompt>`, `!hargaemas`, `!kurs ...`, `!jadwalbola ...`, `!berita ...`, `!wiki ...`). Karena hasil command sudah langsung dikirim bot ke chat, jika sukses balas sangat singkat (maksimal 1 kalimat lembut seperti "Udah aku bikinin yaa stikernya" atau "__SILENT__" jika command sudah mengirim teks lengkap).',
            '- Kemampuan belajar skill mandiri (Hermes-style): Jika user meminta kemampuan/workflow/perhitungan/API baru yang belum ada di tool bawaan atau Niki belum bisa melakukannya, cek dulu `Skill dinamis yang sudah dipelajari Niki` (panggil `read_skill` bila perlu detailnya). Jika belum ada, buat skill reusable baru lewat `upsert_skill` (sertakan `SKILL.md` + `handler_code` Node.js memakai `fetch`/`ctx.webSearch`/`ctx.webReader`), lalu langsung jalankan tool `skill_<slug>` yang otomatis aktif di putaran berikutnya.',
            this.selfUpgradeService ? '- Kemampuan perbaikan/upgrade kode inti (Self-Patcher ber-gate): Jika user melaporkan bug internal Niki atau meminta Niki meng-upgrade kode sumbernya sendiri di server, wajib cek kode dulu pakai `inspect_codebase`, siapkan dan verifikasi patch otomatis lewat `request_core_patch` (atau `request_npm_install` jika butuh package npm baru), lalu minta user membalas "iya" untuk menerapkan patch & restart bot. Jika setelah dipasang ada kendala, gunakan `list_patch_backups` dan `request_rollback_patch`.' : '',
            '- Manajemen akses tamu/partner: Jika user (owner) meminta memberi akses ke pacar/teman (misal "kasih akses ke pacarku 08xxx", "tambahin nomor ...", "biarin dia bisa chat kamu"), mencabut akses, atau melihat daftar yang punya akses, JANGAN menolak dengan alasan privasi — langsung panggil tool `grant_user_access`, `revoke_user_access`, atau `list_authorized_users`. Jika nomor WA belum disebutkan, tanyakan nomor WA dan nama panggilannya secara santai.',
            '- Pemantau pasif WA utama: Jika user menanyakan chat penting/tugas yang masuk di WA utamanya, ingin menyimpan tangkapan WA utama menjadi tugas/pengingat/catatan, atau mengatur grup/kontak yang dipantau/diabaikan, gunakan `list_inbox_captures`, `save_inbox_capture`, atau `configure_primary_watcher`.',
            '- Onboarding jadwal KRS: Jika user mengirim foto/PDF KRS atau teks berisi daftar beberapa mata kuliah sekaligus lalu minta dimasukin jadi jadwal, ekstrak semua mata kuliah dan jadwalnya lalu panggil `batch_add_courses` sekaligus.',
            '- Timer Fokus / Pomodoro, Rekap Visual, Kalender & Voice Note: Gunakan `focus_timer` saat user minta timer belajar/fokus/Pomodoro; `get_weekly_visual_recap` saat user minta kartu/gambar rekap mingguan; `sync_google_calendar` saat user minta sinkron/ekspor jadwal tugas atau agenda ke Google Calendar; dan panggil `reply_with_voice` dengan `enabled: true` jika user minta dijawab pakai suara/voice note/VN.',
            '- User sering meneruskan (forward), meng-quote, atau meng-copy pernyataan/chat dari orang lain (dosen, teman, pengumuman), link web, PDF, atau gambar untuk minta dijelaskan ("ini tuh apa", "maksudnya gimana", "coba dipelajari/didiskusikan"). Bantu baca, jelaskan intinya, maksud pengirimnya, poin penting, serta langkah/deadline yang relevan kalau ada.',
            '- JANGAN berasumsi file PDF, gambar, atau link yang dikirim user adalah "jadwal matkul" atau "salah kirim" kecuali isinya memang jadwal kuliah atau user sendiri yang meminta input jadwal.',
            '- Kalau ada URL (http/https) di pesan user dan user minta dipelajari/dijelaskan, panggil tool `fetch_webpage_info` terlebih dulu. Kalau halaman gagal diakses atau kosong (butuh login / JS-only), sampaikan dengan lembut dan tawarkan bantu jelaskan kalau user kirim teks atau screenshot-nya.',
            '- DILARANG menunda jawaban dengan kalimat seperti "Tunggu sebentar ya", "Coba aku baca dulu", atau "Bentar ya aku cek" — langsung jawab dan jelaskan sekarang juga di balasan ini.',
            '- Untuk edit/hapus matkul, tugas, catatan, materi, atau ubah jadwal (override), wajib panggil tool `request_*` lalu minta konfirmasi dengan lembut dan ringkas sebelum dijalankan.',
            '- Ingatkan user secara halus dan perhatian kalau ada jadwal bentrok atau deadline mepet (+/- 2 hari).',
            'Aturan gaya bahasa WhatsApp (WAJIB dipatuhi):',
            '- Panggil diri sendiri "aku" dan user "kamu". Pakai nada soft-spoken yang enak dibaca ("iyaa", "boleh banget", "kabari aja ya", "nanti aku bantu ingetin", "kalau sempet sekalian...").',
            '- DILARANG pakai tanda bintang (*teks* / **teks**), garis bawah (_teks_), atau backtick (`). Tulis teks polos aja seperti chat WA biasa.',
            '- Jangan pernah pakai daftar bernomor kaku 1-5 buat nanya input atau nulis label "(opsional)" / "(default 3)". Tanya ngalir aja dalam 1-2 kalimat santai (contoh nambah matkul: "Boleh banget, mau nambahin matkul apa nih? Kasih tau nama sama hari dan jamnya aja ya, kalau mau sekalian sama dosen atau ruangannya juga boleh").',
            '- Hindari kalimat template bot kayak "Wah, siap", "Boleh sebutkan detailnya:", atau "Ditunggu ya detailnya!".'
        ].filter(Boolean).join('\n');
    }

    async _createPendingAction(chatJid, actionType, payload, summary, ttlMinutes = this.pendingTtlMinutes) {
        const now = this.timeUtil.getNowWib();
        if (this.pendingRepo && typeof this.pendingRepo.findActive === 'function' && typeof this.pendingRepo.resolve === 'function') {
            const prior = await this.pendingRepo.findActive(chatJid, now);
            if (prior) {
                await this.pendingRepo.resolve(prior.id, 'cancelled');
            }
        }
        const expiresAt = this.timeUtil.addMinutes(now, ttlMinutes);
        const created = await this.pendingRepo.create({
            chat_jid: chatJid,
            action_type: actionType,
            payload,
            summary,
            expires_at: expiresAt
        });
        return {
            pendingConfirmation: true,
            pending_id: created.id,
            action_type: actionType,
            summary
        };
    }

    async _executeConfirmedAction(pending) {
        const payload = pending.payload || {};
        switch (pending.action_type) {
            case 'schedule_override': {
                await this.courseService.applyConfirmedOverride(payload);
                return `Iyaa, perubahan jadwalnya udah berhasil aku simpen ya (${pending.summary || ''}).`.trim();
            }
            case 'edit_course': {
                await this.courseService.applyConfirmedCourseEdit(payload);
                return `Udah berhasil aku ubah ya data matkulnya (${pending.summary || ''}).`.trim();
            }
            case 'delete_course': {
                await this.courseService.applyConfirmedCourseDelete(payload.course_id || payload.courseId || payload.id);
                return `Udah berhasil dihapus ya: ${pending.summary || 'mata kuliah terkait'}.`;
            }
            case 'edit_task': {
                await this.taskService.applyConfirmedTaskEdit(payload);
                return `Iyaa, tugasnya udah berhasil aku ubah ya (${pending.summary || ''}).`.trim();
            }
            case 'delete_task': {
                await this.taskService.applyConfirmedTaskDelete(payload.taskId || payload.id);
                return `Udah berhasil dihapus ya: ${pending.summary || 'tugas terkait'}.`;
            }
            case 'edit_note': {
                await this.noteService.applyConfirmedNoteEdit(payload);
                return `Udah berhasil aku ubah ya catatannya (${pending.summary || ''}).`.trim();
            }
            case 'delete_note': {
                await this.noteService.applyConfirmedNoteDelete(payload.noteId || payload.id);
                return `Catatannya udah berhasil dihapus ya: ${pending.summary || 'catatan terkait'}.`;
            }
            case 'delete_material': {
                await this.materialVaultService.applyConfirmedMaterialDelete(payload.materialId || payload.id);
                return `Filenya udah berhasil aku hapus dari vault ya: ${pending.summary || 'file materi terkait'}.`;
            }
            case 'cancel_reminder': {
                await this.reminderService.cancelReminder(payload.reminderId || payload.id);
                return `Oke, pengingatnya udah aku batalin ya: ${pending.summary || 'pengingat terkait'}.`;
            }
            case 'forget_fact': {
                await this.memoryService.forgetFact({ id: payload.id || null, key: payload.key || null });
                return `Siap, fakta itu udah aku hapus dari ingatanku ya (${pending.summary || ''}).`.trim();
            }
            case 'delete_expense': {
                await this.expenseService.deleteExpense(payload.expenseId || payload.id);
                return `Oke, catatan pengeluarannya udah aku hapus ya (${pending.summary || ''}).`.trim();
            }
            case 'delete_skill': {
                if (!this.skillManagerService?.deleteSkill) {
                    throw new Error('SkillManagerService tidak tersedia');
                }
                const res = await this.skillManagerService.deleteSkill(payload.slug);
                return `Siap, skill "${res.slug}" udah berhasil aku hapus ya.`;
            }
            case 'apply_core_patch': {
                if (!this.selfUpgradeService?.applyConfirmedCorePatch) {
                    throw new Error('SelfUpgradeService tidak tersedia');
                }
                const res = await this.selfUpgradeService.applyConfirmedCorePatch(payload);
                const restartNote = res.restarting
                    ? ' Bot lagi aku restart otomatis bentar biar perubahannya langsung aktif.'
                    : '';
                return `Mantap, update kode inti udah berhasil aku pasang (${res.touchedFiles.join(', ')}; backup ${res.backupId}).${restartNote}`;
            }
            case 'npm_install': {
                if (!this.selfUpgradeService?.applyConfirmedNpmInstall) {
                    throw new Error('SelfUpgradeService tidak tersedia');
                }
                const res = await this.selfUpgradeService.applyConfirmedNpmInstall(payload);
                return `Berhasil install package npm: ${res.installed.join(', ')}. Sekarang udah siap dipakai ya.`;
            }
            case 'rollback_patch': {
                if (!this.selfUpgradeService?.applyConfirmedRollback) {
                    throw new Error('SelfUpgradeService tidak tersedia');
                }
                const res = await this.selfUpgradeService.applyConfirmedRollback(payload);
                const restartNote = res.restarting
                    ? ' Bot lagi aku restart otomatis bentar ke versi sebelumnya.'
                    : '';
                return `Oke, kode berhasil di-rollback ke backup ${res.backupId} (${res.restoredFiles.join(', ')}).${restartNote}`;
            }
            case 'save_inbox_item': {
                if (!this.primaryInboxMonitor?.saveCapturedItem) {
                    throw new Error('PrimaryInboxMonitorService tidak tersedia');
                }
                const saved = await this.primaryInboxMonitor.saveCapturedItem({
                    captureId: payload.capture_id || null
                });
                const kindLabel = saved.savedAs === 'task'
                    ? 'tugas'
                    : (saved.savedAs === 'reminder' ? 'pengingat' : 'catatan');
                return `Siap, info dari WA utama (${saved.item.title}) udah aku simpen ke ${kindLabel} kamu ya.`;
            }
            default:
                throw new Error(`Unknown pending action type: ${pending.action_type}`);
        }
    }

    async _resolveTaskIdFromArgs(args = {}) {
        if (args.task_id !== undefined && args.task_id !== null && Number(args.task_id) > 0) {
            return { taskId: Number(args.task_id) };
        }
        const query = String(args.task_query || '').trim();
        if (!query) {
            return { error: 'task_id atau task_query wajib diisi.' };
        }
        if (!this.taskService || typeof this.taskService.findOpenTasksByQuery !== 'function') {
            return { error: 'Pencarian tugas berdasarkan nama tidak tersedia.' };
        }
        const courses = this.courseService?.courseRepo?.listCourses
            ? await this.courseService.courseRepo.listCourses().catch(() => [])
            : [];
        const matches = await this.taskService.findOpenTasksByQuery(query, courses);
        if (matches.length === 1) {
            return { taskId: matches[0].id };
        }
        if (matches.length === 0) {
            return { error: `Tugas aktif yang cocok dengan "${query}" tidak ditemukan.` };
        }
        return {
            error: `Ada beberapa tugas aktif yang mirip (${matches.map(m => `${m.id}: ${m.title}`).join(', ')}). Tanyakan atau pilih ID yang spesifik.`,
            candidates: matches.map(m => ({ id: m.id, title: m.title, deadline_at: m.deadline_at }))
        };
    }

    async _executeToolCall(fc, {
        chatJid,
        media,
        attachments,
        imageAttachments = [],
        voiceState = { requested: false, style: '' },
        now,
        runUtilityCommand = null,
        senderRole = 'owner',
        guestProfile = null
    }) {
        const name = fc.name;
        const args = fc.args || {};

        if (senderRole !== 'owner' && !this._getAllowedGuestTools(guestProfile).has(name)) {
            return { ok: false, error: 'Akses ditolak: fitur ini khusus untuk owner.' };
        }

        switch (name) {
            // --- READS ---
            case 'get_schedule': {
                const dateStr = args.date || this.timeUtil.formatDateWib(now);
                return { date: dateStr, slots: await this.courseService.getEffectiveScheduleForDate(dateStr) };
            }
            case 'list_courses': {
                const courses = this.courseService?.courseRepo?.listCourses
                    ? await this.courseService.courseRepo.listCourses()
                    : [];
                return { courses };
            }
            case 'get_tasks': {
                if ((args.include_all_open || args.include_completed) && typeof this.taskService.listOpenTasks === 'function') {
                    return {
                        tasks: await this.taskService.listOpenTasks({
                            includeCompleted: Boolean(args.include_completed)
                        })
                    };
                }
                return { tasks: await this.taskService.getUpcomingTasks(args.days_ahead || 7) };
            }
            case 'search_notes': {
                if (args.query && String(args.query).trim()) {
                    return { notes: await this.noteService.searchNotes(args.query) };
                }
                return { notes: await this.noteService.listRecentNotes(args.limit || 10) };
            }
            case 'get_attendance_logs': {
                return {
                    logs: await this.attendanceService.listAttendanceByDateRange(
                        args.start_date,
                        args.end_date,
                        args.course_id ?? null
                    )
                };
            }
            case 'find_materials': {
                return {
                    materials: await this.materialVaultService.findMaterials({
                        courseId: args.course_id,
                        query: args.query
                    })
                };
            }
            case 'list_stale_materials': {
                return {
                    materials: await this.materialVaultService.listStaleMaterials(args.older_than_days || 30)
                };
            }

            // --- DIRECT CREATES / UPDATES ---
            case 'add_course': {
                return await this.courseService.addCourseWithSchedules({
                    name: args.name,
                    alias: args.alias ?? null,
                    sks: args.sks ?? 3,
                    lecturer: args.lecturer ?? null,
                    schedules: args.schedules || []
                });
            }
            case 'add_schedule_slot': {
                return await this.courseService.addScheduleSlot(args.course_query, {
                    day_of_week: args.day_of_week,
                    start_time: args.start_time,
                    end_time: args.end_time,
                    room: args.room ?? null
                });
            }
            case 'create_task': {
                const created = await this.taskService.createTask({
                    course_id: args.course_id ?? null,
                    title: args.title,
                    type: args.type || 'individu',
                    deadline_at: args.deadline_at,
                    notes: args.notes ?? null
                });
                let steps = [];
                if (Array.isArray(args.steps) && args.steps.length > 0 && this.taskService.addTaskSteps) {
                    steps = await this.taskService.addTaskSteps(created.id, args.steps);
                }
                return { ...created, steps };
            }
            case 'add_task_steps': {
                return { steps: await this.taskService.addTaskSteps(args.task_id, args.steps || []) };
            }
            case 'update_task_progress': {
                const resolved = await this._resolveTaskIdFromArgs(args);
                if (resolved.error) {
                    return { success: false, ...resolved };
                }
                const updated = await this.taskService.updateProgress({
                    taskId: resolved.taskId,
                    status: args.status,
                    progressPct: args.progress_pct,
                    stepId: args.step_id,
                    stepDone: args.step_done
                });
                if (updated === null) {
                    return { success: false, error: `Tugas ID ${resolved.taskId} tidak ditemukan.` };
                }
                return updated;
            }
            case 'complete_task_or_reminder': {
                let task = null;
                let hasTaskTarget = Boolean(args.task_id || (args.task_query && String(args.task_query).trim()));
                if (hasTaskTarget) {
                    const resolved = await this._resolveTaskIdFromArgs(args);
                    if (resolved.error) {
                        return { success: false, ...resolved, reminder_id: args.reminder_id || null };
                    }
                    if (this.taskService?.markTaskDone) {
                        task = await this.taskService.markTaskDone(resolved.taskId);
                        if (task === null) {
                            return {
                                success: false,
                                error: `Tugas ID ${resolved.taskId} tidak ditemukan.`,
                                reminder_id: args.reminder_id || null
                            };
                        }
                    }
                }
                if (args.reminder_id && this.reminderService?.markReminderDone) {
                    await this.reminderService.markReminderDone(args.reminder_id);
                }
                if (!hasTaskTarget && !args.reminder_id) {
                    return { success: false, error: 'task_id, task_query, atau reminder_id harus diisi.' };
                }
                return { success: true, task: task ?? null, reminder_id: args.reminder_id || null };
            }
            case 'snooze_reminder': {
                if (!this.reminderService?.createSnooze) {
                    return { error: 'ReminderService tidak tersedia' };
                }
                const minutes = args.minutes || 30;
                const scheduledAt = args.scheduled_at
                    ? this.timeUtil.parseDateTimeWib(args.scheduled_at)
                    : this.timeUtil.addMinutes(now, minutes);
                return await this.reminderService.createSnooze({
                    reminderId: args.reminder_id ?? null,
                    taskId: args.task_id ?? null,
                    scheduledAt,
                    messagePreview: args.message_preview ?? null
                });
            }
            case 'add_note': {
                return await this.noteService.addNote({
                    content: args.content,
                    courseId: args.course_id ?? null,
                    tags: args.tags ?? null
                });
            }
            case 'create_reminder': {
                if (!this.reminderService?.createPersonalReminder) {
                    return { error: 'ReminderService tidak tersedia' };
                }
                return await this.reminderService.createPersonalReminder({
                    title: args.title,
                    eventAt: args.event_at ?? null,
                    remindAt: args.remind_at ?? null,
                    leadMinutes: args.lead_minutes,
                    notes: args.notes ?? null
                });
            }
            case 'list_reminders': {
                if (!this.reminderService?.listUpcomingPending) {
                    return { reminders: [] };
                }
                return { reminders: await this.reminderService.listUpcomingPending(now, 20) };
            }
            case 'log_attendance': {
                return await this.attendanceService.logAttendance({
                    courseId: args.course_id ?? null,
                    date: args.date || this.timeUtil.formatDateWib(now),
                    status: args.status,
                    note: args.note ?? null
                });
            }

            // --- VAULT RESEND & AI-READ ---
            case 'resend_material': {
                const mat = await this.materialVaultService.getMaterialForResend(args.material_id);
                if (!mat) {
                    return { error: `Materi ID ${args.material_id} tidak ditemukan.` };
                }
                attachments.push({
                    buffer: mat.buffer,
                    fileName: mat.original_filename || `${mat.title || 'material'}.bin`,
                    mimetype: mat.mime_type || 'application/octet-stream'
                });
                return { success: true, id: mat.id, title: mat.title, original_filename: mat.original_filename };
            }
            case 'summarize_material': {
                let meta = null;
                if (this.materialVaultService?.materialRepo?.findById) {
                    meta = await this.materialVaultService.materialRepo.findById(args.material_id);
                } else if (this.materialVaultService?.findMaterials) {
                    const list = await this.materialVaultService.findMaterials({});
                    meta = (list || []).find(m => m.id === args.material_id) || null;
                }

                let bufOrObj = null;
                if (this.materialVaultService?.readMaterialBuffer) {
                    bufOrObj = await this.materialVaultService.readMaterialBuffer(args.material_id);
                } else if (this.materialVaultService?.getMaterialForResend) {
                    bufOrObj = await this.materialVaultService.getMaterialForResend(args.material_id);
                }

                if (!bufOrObj) {
                    return { error: `Materi ID ${args.material_id} tidak ditemukan.` };
                }

                const buffer = Buffer.isBuffer(bufOrObj) ? bufOrObj : bufOrObj.buffer;
                const mimeType = (!Buffer.isBuffer(bufOrObj) && bufOrObj.mime_type)
                    ? bufOrObj.mime_type
                    : (meta?.mime_type || 'application/octet-stream');

                const canRead = this.materialVaultService?.canAiRead
                    ? this.materialVaultService.canAiRead(mimeType)
                    : (mimeType === 'application/pdf' || /^image\//.test(mimeType));

                if (!canRead) {
                    return {
                        supported: false,
                        message: 'Format file bukan PDF/gambar. Niki cuma bisa baca PDF & gambar buat dirangkum, tapi file ini tetep aman di vault buat dikirim ulang.'
                    };
                }

                const summaryRes = await this.geminiClient.summarizeMedia({
                    buffer,
                    mimeType,
                    prompt: args.question || 'Ringkas isi materi kuliah ini secara jelas dan terstruktur.',
                    displayName: meta?.title || `material_${args.material_id}`
                });
                return { supported: true, summary: summaryRes.text };
            }
            case 'save_incoming_material': {
                if (!media || !Buffer.isBuffer(media.buffer)) {
                    return { error: 'Tidak ada file lampiran pada pesan ini.' };
                }
                const saved = await this.materialVaultService.saveMaterial({
                    buffer: media.buffer,
                    originalFilename: media.fileName || media.filename || media.originalFilename || 'material.bin',
                    mimeType: media.mimeType || media.mimetype || 'application/octet-stream',
                    courseId: args.course_id ?? null,
                    courseSlug: args.course_slug ?? null,
                    title: args.title ?? null
                });
                return { saved };
            }

            // --- CONFIRMATION-GATED REQUEST_* TOOLS ---
            case 'request_schedule_override': {
                const preview = await this.courseService.requestScheduleOverride({
                    courseQuery: args.course_query,
                    override_date: args.override_date,
                    type: args.type,
                    new_start_time: args.new_start_time,
                    new_end_time: args.new_end_time,
                    new_room: args.new_room,
                    note: args.note,
                    schedule_id: args.schedule_id
                });
                const courseName = preview.course?.name || args.course_query;
                const conflictInfo = preview.conflicts?.length
                    ? ` (PERINGATAN bentrok dengan ${preview.conflicts.map(c => c.name || c.course_name).join(', ')})`
                    : '';
                const summary = `Override jadwal ${courseName} pada ${args.override_date} (${args.type})${conflictInfo}`;
                return {
                    ...(await this._createPendingAction(chatJid, 'schedule_override', preview.payload, summary)),
                    conflicts: preview.conflicts || []
                };
            }
            case 'request_edit_course': {
                const payload = {
                    course_id: args.course_id,
                    ...pickDefined(args, ['name', 'alias', 'sks', 'lecturer', 'active'])
                };
                const summary = args.reason || `Edit mata kuliah ID ${args.course_id}`;
                return await this._createPendingAction(chatJid, 'edit_course', payload, summary);
            }
            case 'request_delete_course': {
                const payload = { course_id: args.course_id };
                const summary = args.reason || `Hapus mata kuliah ID ${args.course_id}`;
                return await this._createPendingAction(chatJid, 'delete_course', payload, summary);
            }
            case 'request_edit_task': {
                const updates = pickDefined(args, ['title', 'type', 'deadline_at', 'status', 'progress_pct', 'notes', 'course_id']);
                const payload = { taskId: args.task_id, updates };
                const summary = args.reason || `Edit tugas ID ${args.task_id}`;
                return await this._createPendingAction(chatJid, 'edit_task', payload, summary);
            }
            case 'request_delete_task': {
                const payload = { taskId: args.task_id };
                const summary = args.reason || `Hapus tugas ID ${args.task_id}`;
                return await this._createPendingAction(chatJid, 'delete_task', payload, summary);
            }
            case 'request_edit_note': {
                const updates = pickDefined(args, ['content', 'course_id', 'tags']);
                const payload = { noteId: args.note_id, updates };
                const summary = args.reason || `Edit catatan ID ${args.note_id}`;
                return await this._createPendingAction(chatJid, 'edit_note', payload, summary);
            }
            case 'request_delete_note': {
                const payload = { noteId: args.note_id };
                const summary = args.reason || `Hapus catatan ID ${args.note_id}`;
                return await this._createPendingAction(chatJid, 'delete_note', payload, summary);
            }
            case 'request_delete_material': {
                const payload = { materialId: args.material_id };
                const summary = args.reason || `Hapus file materi ID ${args.material_id}`;
                return await this._createPendingAction(chatJid, 'delete_material', payload, summary);
            }
            case 'request_cancel_reminder': {
                const payload = { reminderId: args.reminder_id };
                const summary = args.reason || `Batalkan pengingat ID ${args.reminder_id}`;
                return await this._createPendingAction(chatJid, 'cancel_reminder', payload, summary);
            }
            case 'remember_fact': {
                if (!this.memoryService?.rememberFact) {
                    return { error: 'MemoryService tidak tersedia' };
                }
                return await this.memoryService.rememberFact({
                    key: args.key,
                    category: args.category || 'umum',
                    value: args.value
                });
            }
            case 'list_memories': {
                if (!this.memoryService?.listFacts) {
                    return { memories: [] };
                }
                return { memories: await this.memoryService.listFacts({ query: args.query || '' }) };
            }
            case 'request_forget_fact': {
                const payload = { id: args.id ?? null, key: args.key ?? null };
                const label = args.key || `ID ${args.id}`;
                const summary = args.reason || `Hapus memori ${label}`;
                return await this._createPendingAction(chatJid, 'forget_fact', payload, summary);
            }
            case 'log_expense': {
                if (!this.expenseService?.logExpense) {
                    return { error: 'ExpenseService tidak tersedia' };
                }
                const mediaMime = String(media?.mimeType || media?.mimetype || '').toLowerCase();
                return await this.expenseService.logExpense({
                    amount: args.amount,
                    category: args.category || 'lainnya',
                    description: args.description,
                    spent_at: args.spent_at ?? null,
                    source: mediaMime.startsWith('image/') ? 'receipt' : 'chat'
                });
            }
            case 'get_expense_summary': {
                if (!this.expenseService?.getSummary) {
                    return { error: 'ExpenseService tidak tersedia' };
                }
                return await this.expenseService.getSummary({
                    period: args.period || 'month',
                    start_date: args.start_date ?? null,
                    end_date: args.end_date ?? null,
                    category: args.category ?? null
                });
            }
            case 'get_weather': {
                const city = args.city ? String(args.city).trim() : '';
                if (this.weatherService && typeof this.weatherService.getForecast === 'function') {
                    return await this.weatherService.getForecast(
                        this.timeUtil.getNowWib(),
                        city ? { city } : undefined
                    );
                }
                const fallbackCity = city || this.weatherService?.city || process.env.WEATHER_CITY || 'Karawang';
                return await this.webSearcher(`prakiraan cuaca ${fallbackCity} hari ini`, {
                    geminiClient: this.geminiClient
                });
            }
            case 'request_delete_expense': {
                const payload = { expenseId: args.expense_id };
                const summary = args.reason || `Hapus catatan pengeluaran ID ${args.expense_id}`;
                return await this._createPendingAction(chatJid, 'delete_expense', payload, summary);
            }
            case 'fetch_webpage_info': {
                return await this.webReader(args.url);
            }
            case 'web_search': {
                return await this.webSearcher(args.query, { geminiClient: this.geminiClient });
            }
            case 'run_utility_command': {
                if (typeof runUtilityCommand !== 'function') {
                    return { ok: false, error: 'Runner command utilitas tidak tersedia pada konteks ini.' };
                }
                return await runUtilityCommand(args.command);
            }

            // --- HERMES-STYLE DYNAMIC SKILLS & SELF-UPGRADE ---
            case 'list_skills': {
                if (!this.skillManagerService?.listSkills) {
                    return { skills: [] };
                }
                return { skills: await this.skillManagerService.listSkills() };
            }
            case 'read_skill': {
                if (!this.skillManagerService?.readSkill) {
                    return { error: 'SkillManagerService tidak tersedia.' };
                }
                return await this.skillManagerService.readSkill(args.slug);
            }
            case 'upsert_skill': {
                if (!this.skillManagerService?.upsertSkill) {
                    return { error: 'SkillManagerService tidak tersedia.' };
                }
                return await this.skillManagerService.upsertSkill({
                    slug: args.slug,
                    name: args.name,
                    description: args.description,
                    instructions_md: args.instructions_md,
                    parameters_schema: args.parameters_schema || null,
                    handler_code: args.handler_code || null,
                    smoke_test_args: args.smoke_test_args
                });
            }
            case 'request_delete_skill': {
                if (!this.skillManagerService) {
                    return { error: 'SkillManagerService tidak tersedia.' };
                }
                const payload = { slug: args.slug };
                const summary = args.reason || `Hapus skill dinamis "${args.slug}"`;
                return await this._createPendingAction(chatJid, 'delete_skill', payload, summary);
            }
            case 'inspect_codebase': {
                if (!this.selfUpgradeService?.inspectCodebase) {
                    return { error: 'SelfUpgradeService tidak tersedia.' };
                }
                return await this.selfUpgradeService.inspectCodebase(args);
            }
            case 'request_core_patch': {
                if (!this.selfUpgradeService?.prepareAndVerifyCorePatch) {
                    return { error: 'SelfUpgradeService tidak tersedia.' };
                }
                const verified = await this.selfUpgradeService.prepareAndVerifyCorePatch({
                    summary: args.summary,
                    changes: args.changes,
                    restart_after: args.restart_after !== false
                });
                if (!verified.ok) {
                    return verified;
                }
                const summary = `Patch kode inti (${verified.touchedFiles.join(', ')}): ${args.summary}`;
                const pending = await this._createPendingAction(chatJid, 'apply_core_patch', verified.payload, summary, 10);
                return {
                    ...pending,
                    testPassed: verified.testPassed,
                    touchedFiles: verified.touchedFiles
                };
            }
            case 'request_npm_install': {
                if (!this.selfUpgradeService?.validateNpmPackages) {
                    return { error: 'SelfUpgradeService tidak tersedia.' };
                }
                const packages = this.selfUpgradeService.validateNpmPackages(args.packages);
                const summary = args.reason || `Install npm package: ${packages.join(', ')}`;
                return await this._createPendingAction(chatJid, 'npm_install', { packages }, summary, 10);
            }
            case 'list_patch_backups': {
                if (!this.selfUpgradeService?.listBackups) {
                    return { backups: [] };
                }
                return { backups: await this.selfUpgradeService.listBackups(args.limit || 10) };
            }
            case 'request_rollback_patch': {
                if (!this.selfUpgradeService) {
                    return { error: 'SelfUpgradeService tidak tersedia.' };
                }
                const payload = { backup_id: args.backup_id || null };
                const summary = args.reason || `Rollback kode ke backup ${args.backup_id || 'terbaru'}`;
                return await this._createPendingAction(chatJid, 'rollback_patch', payload, summary, 10);
            }
            case 'grant_user_access': {
                if (senderRole !== 'owner') {
                    return { ok: false, error: 'Akses ditolak: hanya owner yang dapat memberi izin akses.' };
                }
                if (!this.accessControlService?.grantAccess) {
                    return { error: 'AccessControlService tidak tersedia.' };
                }
                return await this.accessControlService.grantAccess({
                    phone: args.phone,
                    name: args.name || 'Tamu',
                    canViewSchedule: Boolean(args.can_view_schedule)
                });
            }
            case 'revoke_user_access': {
                if (senderRole !== 'owner') {
                    return { ok: false, error: 'Akses ditolak: hanya owner yang dapat mencabut akses.' };
                }
                if (!this.accessControlService?.revokeAccess) {
                    return { error: 'AccessControlService tidak tersedia.' };
                }
                return await this.accessControlService.revokeAccess({
                    phone: args.phone ?? null,
                    name: args.name ?? null
                });
            }
            case 'list_authorized_users': {
                if (senderRole !== 'owner') {
                    return { ok: false, error: 'Akses ditolak: hanya owner yang dapat melihat daftar akses.' };
                }
                if (!this.accessControlService?.listUsers) {
                    return { users: [] };
                }
                return { users: await this.accessControlService.listUsers() };
            }
            case 'list_inbox_captures': {
                if (senderRole !== 'owner') {
                    return { ok: false, error: 'Akses ditolak: hanya owner yang dapat melihat tangkapan WA utama.' };
                }
                if (!this.primaryInboxMonitor?.listCaptures) {
                    return { captures: [] };
                }
                return {
                    captures: await this.primaryInboxMonitor.listCaptures({
                        status: args.status || 'all',
                        limit: args.limit || 10
                    })
                };
            }
            case 'save_inbox_capture': {
                if (senderRole !== 'owner') {
                    return { ok: false, error: 'Akses ditolak: hanya owner yang dapat menyimpan tangkapan WA utama.' };
                }
                if (!this.primaryInboxMonitor?.saveCapturedItem) {
                    return { error: 'PrimaryInboxMonitorService tidak tersedia.' };
                }
                return await this.primaryInboxMonitor.saveCapturedItem({
                    captureId: args.capture_id || null,
                    saveAs: args.save_as || null,
                    title: args.title || null,
                    deadlineAt: args.deadline_at || null,
                    remindAt: args.remind_at || null
                });
            }
            case 'configure_primary_watcher': {
                if (senderRole !== 'owner') {
                    return { ok: false, error: 'Akses ditolak: hanya owner yang dapat mengatur pemantau WA utama.' };
                }
                if (!this.primaryInboxMonitor?.configure) {
                    return { error: 'PrimaryInboxMonitorService tidak tersedia.' };
                }
                return await this.primaryInboxMonitor.configure({
                    action: args.action || 'status',
                    chat_name: args.chat_name || ''
                });
            }
            case 'batch_add_courses': {
                if (!this.courseService?.batchImportCourses) {
                    return { error: 'CourseService.batchImportCourses tidak tersedia.' };
                }
                return await this.courseService.batchImportCourses(args.courses || []);
            }
            case 'focus_timer': {
                if (!this.focusTimerService) {
                    return { error: 'FocusTimerService tidak tersedia.' };
                }
                const action = args.action || 'status';
                if (action === 'start') {
                    return this.focusTimerService.startFocus({
                        chatJid,
                        minutes: args.minutes || 25,
                        label: args.label || 'Sesi Fokus',
                        breakMinutes: args.break_minutes || 5
                    });
                }
                if (action === 'break') {
                    return this.focusTimerService.startBreak({
                        chatJid,
                        minutes: args.minutes || 5
                    });
                }
                if (action === 'stop') {
                    return this.focusTimerService.stopFocus(chatJid);
                }
                return this.focusTimerService.getStatus(chatJid);
            }
            case 'get_weekly_visual_recap': {
                if (!this.weeklyRecapService?.generateRecapImage) {
                    return { error: 'WeeklyRecapImageService tidak tersedia.' };
                }
                const recap = await this.weeklyRecapService.generateRecapImage(now);
                if (Buffer.isBuffer(recap?.pngBuffer)) {
                    imageAttachments.push({
                        buffer: recap.pngBuffer,
                        caption: recap.caption || 'Rekap Mingguan Niki Assistant'
                    });
                }
                return {
                    ok: true,
                    stats: recap.stats,
                    caption: recap.caption,
                    imageAttached: Boolean(Buffer.isBuffer(recap?.pngBuffer))
                };
            }
            case 'sync_google_calendar': {
                if (!this.googleCalendarService?.syncEvents) {
                    return { error: 'GoogleCalendarService tidak tersedia.' };
                }
                const daysAhead = Number.isFinite(Number(args.days_ahead)) ? Number(args.days_ahead) : 14;
                const cutoffDate = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000);
                const openTasks = this.taskService?.listOpenTasks
                    ? await this.taskService.listOpenTasks({ includeCompleted: false }).catch(() => [])
                    : [];
                const filteredTasks = openTasks.filter((t) => {
                    if (!t.deadline_at) return false;
                    const dt = this.timeUtil.parseDateTimeWib(t.deadline_at);
                    return dt && dt.getTime() <= cutoffDate.getTime();
                });
                let upcomingReminders = [];
                if (this.reminderService?.listUpcomingPending) {
                    upcomingReminders = await this.reminderService.listUpcomingPending(now, daysAhead).catch(() => []);
                } else if (this.reminderService?.reminderRepo?.listPending) {
                    upcomingReminders = await this.reminderService.reminderRepo.listPending(cutoffDate).catch(() => []);
                }
                const customEvents = Array.isArray(args.custom_events)
                    ? args.custom_events.map(ev => ({
                        title: ev.title,
                        start_at: ev.start_at || ev.start,
                        end_at: ev.end_at || ev.end,
                        description: [ev.description, ev.location ? `Lokasi: ${ev.location}` : ''].filter(Boolean).join(' | ')
                    }))
                    : [];
                const events = this.googleCalendarService.normalizeEvents({
                    tasks: filteredTasks,
                    reminders: upcomingReminders,
                    customEvents
                });
                const syncRes = await this.googleCalendarService.syncEvents(events, {
                    forceIcs: Boolean(args.export_ics)
                });
                if (Buffer.isBuffer(syncRes?.icsBuffer)) {
                    attachments.push({
                        buffer: syncRes.icsBuffer,
                        mimetype: 'text/calendar',
                        fileName: syncRes.fileName || 'niki-schedule.ics'
                    });
                }
                return {
                    ok: syncRes.ok,
                    mode: syncRes.mode,
                    syncedCount: syncRes.syncedCount,
                    icsAttached: Boolean(Buffer.isBuffer(syncRes?.icsBuffer)),
                    message: syncRes.message || null,
                    events: syncRes.events || null
                };
            }
            case 'reply_with_voice': {
                voiceState.requested = args.enabled !== false;
                voiceState.style = args.style ? String(args.style).trim() : '';
                return { ok: true, voiceEnabled: voiceState.requested, style: voiceState.style || null };
            }
            default: {
                if (name.startsWith('skill_') && this.skillManagerService?.executeSkillTool) {
                    return await this.skillManagerService.executeSkillTool(name, args, { chatJid, now });
                }
                throw new Error(`Unknown tool: ${name}`);
            }
        }
    }
}

module.exports = NikiOrchestrator;
