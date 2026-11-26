/**
 * MemoryService: Business logic for persistent personal facts and user preferences
 */

class MemoryService {
    /**
     * @param {Object} memoryRepo
     */
    constructor(memoryRepo) {
        if (!memoryRepo) {
            throw new Error('memoryRepo is required for MemoryService');
        }
        this.memoryRepo = memoryRepo;
    }

    async rememberFact({ key, category = 'umum', value } = {}) {
        const cleanKey = String(key || '').trim();
        const cleanValue = String(value || '').trim();
        if (!cleanKey || !cleanValue) {
            throw new Error('Key dan nilai memori wajib diisi.');
        }
        return await this.memoryRepo.upsertMemory({
            key: cleanKey,
            category: category || 'umum',
            value: cleanValue
        });
    }

    async listFacts({ query = '', limit = 30 } = {}) {
        if (query && String(query).trim()) {
            return await this.memoryRepo.search(String(query).trim(), limit);
        }
        return await this.memoryRepo.listAll(limit);
    }

    async getPromptSummary(limit = 30) {
        const rows = await this.memoryRepo.listAll(limit);
        return (rows || []).map(r => ({
            id: r.id,
            key: r.fact_key,
            category: r.category,
            value: r.fact_value
        }));
    }

    async forgetFact({ id = null, key = null } = {}) {
        if (!id && !key) {
            throw new Error('Isi id atau key memori yang ingin dihapus.');
        }
        return await this.memoryRepo.deleteByKeyOrId({ id, key });
    }
}

module.exports = MemoryService;
