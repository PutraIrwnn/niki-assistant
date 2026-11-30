/**
 * AccessControlService: Owner-managed whitelist for trusted partner/guest access
 * persisted under storage/access_list.json so it survives VPS code deployments.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { normalizePhone, extractSenderPhones } = require('../utils/ownerGate');

class AccessControlService {
    /**
     * @param {Object} [options]
     * @param {string} [options.filePath]
     */
    constructor({ filePath = path.resolve(process.cwd(), 'storage', 'access_list.json') } = {}) {
        this.filePath = path.resolve(filePath);
        this.users = new Map();
        this.loaded = false;
    }

    async ensureLoaded() {
        if (this.loaded) return;
        try {
            const raw = await fs.readFile(this.filePath, 'utf8');
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed?.users) ? parsed.users : [];
            this.users = new Map();
            for (const entry of list) {
                const phone = normalizePhone(entry?.phone);
                if (!phone) continue;
                this.users.set(phone, {
                    phone,
                    name: String(entry.name || 'Tamu').trim() || 'Tamu',
                    role: 'guest',
                    canViewSchedule: Boolean(entry.canViewSchedule),
                    addedAt: entry.addedAt || new Date().toISOString()
                });
            }
        } catch (err) {
            if (!err || err.code !== 'ENOENT') {
                this.users = new Map();
            }
        }
        this.loaded = true;
    }

    async _persist() {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const payload = {
            updatedAt: new Date().toISOString(),
            users: Array.from(this.users.values())
        };
        await fs.writeFile(this.filePath, JSON.stringify(payload, null, 2), 'utf8');
    }

    async listUsers() {
        await this.ensureLoaded();
        return Array.from(this.users.values());
    }

    async resolveGuestForMessage(msg) {
        await this.ensureLoaded();
        if (this.users.size === 0) return null;
        const candidates = extractSenderPhones(msg);
        for (const phone of candidates) {
            if (this.users.has(phone)) {
                return { ...this.users.get(phone) };
            }
        }
        return null;
    }

    async grantAccess({ phone: rawPhone, name = 'Tamu', canViewSchedule = false } = {}) {
        await this.ensureLoaded();
        const phone = normalizePhone(rawPhone);
        if (!phone || phone.length < 8) {
            throw new Error(`Nomor WhatsApp tidak valid: "${rawPhone}". Sertakan nomor lengkap (misal 0812xxxx atau 62812xxxx).`);
        }

        const existing = this.users.get(phone);
        const cleanName = String(name || existing?.name || 'Tamu').trim() || 'Tamu';
        const entry = {
            phone,
            name: cleanName,
            role: 'guest',
            canViewSchedule: Boolean(canViewSchedule),
            addedAt: existing?.addedAt || new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        this.users.set(phone, entry);
        await this._persist();
        return { ok: true, user: entry };
    }

    async revokeAccess({ phone: rawPhone = null, name = null } = {}) {
        await this.ensureLoaded();
        let targetPhone = rawPhone ? normalizePhone(rawPhone) : '';

        if (!targetPhone && name) {
            const q = String(name).trim().toLowerCase();
            for (const entry of this.users.values()) {
                if (entry.name.toLowerCase() === q || entry.name.toLowerCase().includes(q)) {
                    targetPhone = entry.phone;
                    break;
                }
            }
        }

        if (!targetPhone || !this.users.has(targetPhone)) {
            return { ok: false, error: 'Nomor atau nama tersebut tidak ditemukan di daftar akses tamu.' };
        }

        const removed = this.users.get(targetPhone);
        this.users.delete(targetPhone);
        await this._persist();
        return { ok: true, removed };
    }
}

module.exports = AccessControlService;
