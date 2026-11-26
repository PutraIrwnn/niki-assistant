/**
 * webSearch: Live web search utility using Gemini Google Search grounding
 * with automatic fallback to DuckDuckGo HTML/scrape when unavailable.
 */

const ddg = require('duck-duck-scrape');

async function searchWithDuckDuckGo(query, maxResults = 5, searchImpl = ddg.search) {
    const res = await searchImpl(query, {
        safeSearch: ddg.SafeSearchType?.MODERATE ?? 0
    });
    const rawResults = Array.isArray(res?.results) ? res.results : [];
    const results = rawResults.slice(0, maxResults).map(item => ({
        title: String(item.title || '').trim(),
        url: item.url || '',
        snippet: String(item.description || '').replace(/<[^>]+>/g, '').trim()
    })).filter(r => r.title || r.url);

    return {
        ok: true,
        provider: 'duckduckgo',
        query,
        results
    };
}

/**
 * Executes a live web search.
 * Prefers geminiClient.searchWeb(query) (Google Search grounding) and falls back to DuckDuckGo.
 * @param {string} query
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function performWebSearch(query, { geminiClient = null, duckSearchImpl = null, maxResults = 5 } = {}) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) {
        return { ok: false, error: 'Query pencarian tidak boleh kosong.' };
    }

    if (geminiClient && typeof geminiClient.searchWeb === 'function') {
        try {
            const grounded = await geminiClient.searchWeb(cleanQuery);
            if (grounded && (grounded.summary || (Array.isArray(grounded.sources) && grounded.sources.length > 0))) {
                return {
                    ok: true,
                    provider: 'google_search',
                    query: cleanQuery,
                    summary: grounded.summary || '',
                    sources: (grounded.sources || []).slice(0, maxResults)
                };
            }
        } catch {
            // Fall through to DuckDuckGo fallback
        }
    }

    try {
        return await searchWithDuckDuckGo(cleanQuery, maxResults, duckSearchImpl || ddg.search);
    } catch (err) {
        return {
            ok: false,
            query: cleanQuery,
            error: err?.message || 'Gagal melakukan pencarian web.'
        };
    }
}

module.exports = {
    performWebSearch
};
