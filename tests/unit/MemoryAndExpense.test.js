const test = require('node:test');
const assert = require('node:assert/strict');

const MemoryRepository = require('../../src/assistant/repositories/MemoryRepository');
const MemoryService = require('../../src/assistant/services/MemoryService');
const ExpenseRepository = require('../../src/assistant/repositories/ExpenseRepository');
const ExpenseService = require('../../src/assistant/services/ExpenseService');
const GeminiClient = require('../../src/assistant/ai/GeminiClient');
const { performWebSearch } = require('../../src/assistant/utils/webSearch');

test('MemoryRepository & MemoryService upsert, search, summarize, and delete facts cleanly', async () => {
    const store = [];
    let nextId = 1;
    const mockDb = {
        async execute(sql, params = []) {
            const s = sql.trim().toLowerCase();
            if (s.startsWith('insert into user_memories')) {
                const [key, cat, val] = params;
                const existing = store.find(r => r.fact_key === key);
                if (existing) {
                    existing.category = cat;
                    existing.fact_value = val;
                    existing.updated_at = new Date();
                    return [{ insertId: existing.id, affectedRows: 2 }];
                }
                const row = { id: nextId++, fact_key: key, category: cat, fact_value: val, updated_at: new Date() };
                store.push(row);
                return [{ insertId: row.id, affectedRows: 1 }];
            }
            if (s.startsWith('select') && s.includes('from user_memories') && s.includes('like ?')) {
                const needle = String(params[0]).replace(/%/g, '').toLowerCase();
                return [store.filter(r =>
                    r.fact_key.includes(needle) ||
                    r.category.includes(needle) ||
                    r.fact_value.toLowerCase().includes(needle)
                )];
            }
            if (s.startsWith('select') && s.includes('from user_memories')) {
                return [store.slice().reverse()];
            }
            if (s.startsWith('delete from user_memories where id = ?')) {
                const idx = store.findIndex(r => r.id === params[0]);
                if (idx >= 0) store.splice(idx, 1);
                return [{ affectedRows: idx >= 0 ? 1 : 0 }];
            }
            if (s.startsWith('delete from user_memories where fact_key = ?')) {
                const idx = store.findIndex(r => r.fact_key === params[0]);
                if (idx >= 0) store.splice(idx, 1);
                return [{ affectedRows: idx >= 0 ? 1 : 0 }];
            }
            return [{ affectedRows: 0 }];
        }
    };

    const repo = new MemoryRepository(mockDb);
    const service = new MemoryService(repo);

    await service.rememberFact({ key: 'Kopi Favorit!', category: 'preferensi', value: 'Americano less sugar' });
    await service.rememberFact({ key: 'Kopi Favorit!', category: 'preferensi', value: 'Latte oat milk' });

    const summary = await service.getPromptSummary();
    assert.equal(summary.length, 1);
    assert.equal(summary[0].key, 'kopi_favorit');
    assert.equal(summary[0].value, 'Latte oat milk');

    const matches = await service.listFacts({ query: 'oat' });
    assert.equal(matches.length, 1);

    assert.equal(await service.forgetFact({ key: 'kopi_favorit' }), true);
    assert.equal((await service.getPromptSummary()).length, 0);
});

test('ExpenseRepository & ExpenseService log IDR transactions, summarize by category, and delete', async () => {
    const fixedNow = new Date('2026-11-16T14:00:00+07:00');
    const baseTime = require('../../src/assistant/utils/time');
    const timeUtil = { ...baseTime, getNowWib: () => new Date(fixedNow) };

    const rows = [];
    let nextId = 1;
    const mockDb = {
        async execute(sql, params = []) {
            const s = sql.trim().toLowerCase();
            if (s.startsWith('insert into expenses')) {
                const row = {
                    id: nextId++,
                    amount: params[0],
                    category: params[1],
                    description: params[2],
                    spent_at: params[3],
                    source: params[4]
                };
                rows.push(row);
                return [{ insertId: row.id }];
            }
            if (s.startsWith('select') && s.includes('from expenses')) {
                const [start, end] = params;
                const cat = params[2] || null;
                return [rows.filter(r =>
                    new Date(r.spent_at) >= new Date(start) &&
                    new Date(r.spent_at) <= new Date(end) &&
                    (!cat || r.category === cat)
                )];
            }
            if (s.startsWith('delete from expenses')) {
                const idx = rows.findIndex(r => r.id === params[0]);
                if (idx >= 0) rows.splice(idx, 1);
                return [{ affectedRows: idx >= 0 ? 1 : 0 }];
            }
            return [{ affectedRows: 0 }];
        }
    };

    const service = new ExpenseService(new ExpenseRepository(mockDb), timeUtil);
    const e1 = await service.logExpense({ amount: 28000, category: 'makan_minum', description: 'Es kopi susu' });
    const e2 = await service.logExpense({ amount: 15000, category: 'transport', description: 'Ojek ke kampus', source: 'receipt' });

    assert.match(e1.amount_formatted, /Rp\s?28\.000/);
    assert.equal(e2.source, 'receipt');

    const summary = await service.getSummary({ period: 'today' });
    assert.equal(summary.count, 2);
    assert.equal(summary.total_amount, 43000);
    assert.equal(summary.by_category[0].category, 'makan_minum');

    assert.equal(await service.deleteExpense(e1.id), true);
    const afterDel = await service.getSummary({ period: 'today' });
    assert.equal(afterDel.total_amount, 15000);
});

test('GeminiClient.searchWeb and performWebSearch support Google Search grounding and DuckDuckGo fallback', async () => {
    const client = new GeminiClient({
        apiKey: 'test-key',
        aiClient: {
            models: {
                async generateContent(req) {
                    assert.deepEqual(req.config.tools, [{ googleSearch: {} }]);
                    return {
                        text: 'Pendaftaran beasiswa dibuka sampai 30 November.',
                        candidates: [{
                            groundingMetadata: {
                                groundingChunks: [
                                    { web: { title: 'Portal Beasiswa', uri: 'https://beasiswa.example.id' } }
                                ]
                            }
                        }]
                    };
                }
            }
        }
    });

    const res1 = await performWebSearch('jadwal beasiswa 2026', { geminiClient: client });
    assert.equal(res1.ok, true);
    assert.equal(res1.provider, 'google_search');
    assert.match(res1.summary, /30 November/);
    assert.equal(res1.sources[0].url, 'https://beasiswa.example.id');

    const res2 = await performWebSearch('berita kampus', {
        geminiClient: {
            async searchWeb() {
                throw new Error('search grounding disabled');
            }
        },
        duckSearchImpl: async () => ({
            results: [
                { title: 'Info Kampus', url: 'https://kampus.ac.id', description: '<b>Update</b> semester baru' }
            ]
        })
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.provider, 'duckduckgo');
    assert.equal(res2.results[0].snippet, 'Update semester baru');
});
