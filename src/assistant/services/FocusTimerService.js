/**
 * FocusTimerService: Pomodoro & focus session timers with WhatsApp notifications.
 */

class FocusTimerService {
    /**
     * @param {Object} [options]
     * @param {string|null} [options.ownerJid=null]
     * @param {Function} [options.setTimeoutFn]
     * @param {Function} [options.clearTimeoutFn]
     * @param {Function} [options.nowFn]
     */
    constructor({
        ownerJid = null,
        setTimeoutFn = setTimeout,
        clearTimeoutFn = clearTimeout,
        nowFn = () => Date.now()
    } = {}) {
        this.ownerJid = ownerJid;
        this.setTimeoutFn = setTimeoutFn;
        this.clearTimeoutFn = clearTimeoutFn;
        this.nowFn = nowFn;
        this.botSock = null;
        this.activeTimers = new Map();
    }

    setBotSocket(sock) {
        this.botSock = sock || null;
    }

    _clearTimer(chatJid) {
        const existing = this.activeTimers.get(chatJid);
        if (existing?.timerId) {
            this.clearTimeoutFn(existing.timerId);
        }
        this.activeTimers.delete(chatJid);
        return existing || null;
    }

    async _notifyCompletion(chatJid, entry) {
        const targetJid = chatJid || this.ownerJid;
        if (!this.botSock || typeof this.botSock.sendMessage !== 'function' || !targetJid) {
            return;
        }
        const text = entry.mode === 'break'
            ? `Istirahat ${entry.minutes} menitnya udah kelar ya! Yuk pelan-pelan lanjut sesi fokus berikutnya kalau masih ada yang mau dikerjain.`
            : `Waktu fokus ${entry.minutes} menit (${entry.label}) udah selesai! Keren banget udah konsisten, sekarang ambil istirahat ${entry.breakMinutes} menit dulu ya (minum air & renggangin badan). Mau aku pasangin timer istirahat ${entry.breakMinutes} menit?`;
        await this.botSock.sendMessage(targetJid, { text }).catch(() => {});
    }

    startFocus({ chatJid, minutes = 25, label = 'Sesi Fokus', breakMinutes = 5, mode = 'focus' } = {}) {
        if (!chatJid) {
            throw new Error('chatJid wajib diisi untuk timer fokus.');
        }
        const mins = Math.max(1, Math.min(180, Math.round(Number(minutes) || 25)));
        const breakMins = Math.max(1, Math.min(60, Math.round(Number(breakMinutes) || 5)));
        const cleanLabel = String(label || (mode === 'break' ? 'Istirahat' : 'Sesi Fokus')).trim();

        this._clearTimer(chatJid);

        const startedAt = this.nowFn();
        const endsAt = startedAt + mins * 60 * 1000;
        const entry = {
            chatJid,
            mode: mode === 'break' ? 'break' : 'focus',
            label: cleanLabel,
            minutes: mins,
            breakMinutes: breakMins,
            startedAt,
            endsAt,
            timerId: null
        };

        const timerId = this.setTimeoutFn(() => {
            if (this.activeTimers.get(chatJid) === entry) {
                this.activeTimers.delete(chatJid);
                void this._notifyCompletion(chatJid, entry);
            }
        }, mins * 60 * 1000);

        if (timerId && typeof timerId.unref === 'function') {
            timerId.unref();
        }
        entry.timerId = timerId;
        this.activeTimers.set(chatJid, entry);

        return {
            ok: true,
            active: true,
            mode: entry.mode,
            label: entry.label,
            minutes: entry.minutes,
            breakMinutes: entry.breakMinutes,
            endsAtIso: new Date(endsAt).toISOString()
        };
    }

    startBreak({ chatJid, minutes = 5 } = {}) {
        return this.startFocus({
            chatJid,
            minutes,
            label: 'Istirahat',
            breakMinutes: minutes,
            mode: 'break'
        });
    }

    stopFocus(chatJid) {
        const stopped = this._clearTimer(chatJid);
        if (!stopped) {
            return { ok: true, stopped: false, message: 'Tidak ada sesi fokus yang sedang berjalan.' };
        }
        return {
            ok: true,
            stopped: true,
            label: stopped.label,
            mode: stopped.mode
        };
    }

    getStatus(chatJid) {
        if (chatJid) {
            const entry = this.activeTimers.get(chatJid);
            if (!entry) {
                return { active: false };
            }
            const remainingMs = Math.max(0, entry.endsAt - this.nowFn());
            return {
                active: true,
                mode: entry.mode,
                label: entry.label,
                minutes: entry.minutes,
                remainingMinutes: Math.ceil(remainingMs / 60000),
                endsAtIso: new Date(entry.endsAt).toISOString()
            };
        }
        return {
            activeCount: this.activeTimers.size,
            sessions: Array.from(this.activeTimers.values()).map(e => ({
                mode: e.mode,
                label: e.label,
                remainingMinutes: Math.max(0, Math.ceil((e.endsAt - this.nowFn()) / 60000))
            }))
        };
    }
}

module.exports = FocusTimerService;
