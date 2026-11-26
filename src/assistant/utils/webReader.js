const dns = require('dns');
const net = require('net');
const cheerio = require('cheerio');

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_EXCERPT_CHARS = 3000;

function isPrivateIpv4(ip) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a >= 224) return true; // multicast / reserved
    return false;
}

function isPrivateIp(ip) {
    const normalized = String(ip || '').split('%')[0].toLowerCase();
    const version = net.isIP(normalized);
    if (version === 4) return isPrivateIpv4(normalized);
    if (version === 6) {
        if (normalized === '::' || normalized === '::1') return true;
        if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
        if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return true; // fe80::/10
        if (normalized.startsWith('::ffff:')) {
            return isPrivateIpv4(normalized.slice('::ffff:'.length));
        }
        return false;
    }
    return true;
}

async function validatePublicUrl(rawUrl, lookupFn) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        throw new Error('URL tidak valid.');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Hanya link http atau https yang didukung.');
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
        throw new Error('Host lokal/internal tidak diizinkan.');
    }

    if (net.isIP(hostname)) {
        if (isPrivateIp(hostname)) {
            throw new Error('Alamat IP privat tidak diizinkan.');
        }
        return parsed.toString();
    }

    const records = await lookupFn(hostname, { all: true });
    if (!Array.isArray(records) || records.length === 0) {
        throw new Error('Host tidak ditemukan.');
    }
    for (const rec of records) {
        if (isPrivateIp(rec?.address)) {
            throw new Error('Alamat IP privat tidak diizinkan.');
        }
    }

    return parsed.toString();
}

async function readBodyLimited(response, maxBytes) {
    if (!response.body || typeof response.body.getReader !== 'function') {
        const text = await response.text();
        return text.slice(0, maxBytes);
    }

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - total;
        if (remaining <= 0) {
            await reader.cancel().catch(() => {});
            break;
        }
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(Buffer.from(slice));
        total += slice.byteLength;
        if (total >= maxBytes) {
            await reader.cancel().catch(() => {});
            break;
        }
    }

    return Buffer.concat(chunks).toString('utf8');
}

function extractReadableContent(rawText, contentType, finalUrl) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/xhtml+xml') || (!ct && /<html|<body|<title/i.test(rawText))) {
        const $ = cheerio.load(rawText);
        $('script, style, noscript, svg, template').remove();
        const title = ($('title').first().text() || $('meta[property="og:title"]').attr('content') || '').replace(/\s+/g, ' ').trim();
        const description = ($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || '').replace(/\s+/g, ' ').trim();
        const bodyText = ($('main').text() || $('article').text() || $('body').text() || $.root().text() || '')
            .replace(/\s+/g, ' ')
            .trim();
        const excerpt = bodyText.slice(0, MAX_EXCERPT_CHARS);
        return { url: finalUrl, title, description, excerpt };
    }

    return {
        url: finalUrl,
        title: '',
        description: '',
        excerpt: String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_EXCERPT_CHARS)
    };
}

async function readWebpageSummary(rawUrl, {
    fetchImpl = globalThis.fetch,
    lookupImpl = dns.promises.lookup,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = MAX_BODY_BYTES,
    maxRedirects = MAX_REDIRECTS
} = {}) {
    if (typeof fetchImpl !== 'function') {
        return { ok: false, error: 'Fetch client tidak tersedia.' };
    }

    let currentUrl;
    try {
        currentUrl = await validatePublicUrl(rawUrl, lookupImpl);
    } catch (err) {
        return { ok: false, error: err.message };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        let response = null;
        for (let hop = 0; hop <= maxRedirects; hop += 1) {
            response = await fetchImpl(currentUrl, {
                method: 'GET',
                redirect: 'manual',
                signal: controller.signal,
                headers: {
                    'User-Agent': 'NikiAssistantBot/1.0 (+https://localhost)',
                    'Accept': 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5'
                }
            });

            if (response.status >= 300 && response.status < 400) {
                const location = response.headers?.get?.('location');
                if (!location) {
                    return { ok: false, error: `Redirect tanpa lokasi (${response.status}).` };
                }
                const nextUrl = new URL(location, currentUrl).toString();
                currentUrl = await validatePublicUrl(nextUrl, lookupImpl);
                continue;
            }
            break;
        }

        if (!response || (response.status >= 300 && response.status < 400)) {
            return { ok: false, error: 'Terlalu banyak redirect.' };
        }
        if (!response.ok) {
            return { ok: false, url: currentUrl, error: `Gagal membuka halaman (HTTP ${response.status}).` };
        }

        const contentType = response.headers?.get?.('content-type') || '';
        const ctLower = contentType.toLowerCase();
        if (ctLower && !/(text\/|application\/(xhtml\+xml|json|xml))/.test(ctLower)) {
            return { ok: false, url: currentUrl, error: `Tipe konten bukan halaman teks (${contentType}).` };
        }

        const rawText = await readBodyLimited(response, maxBytes);
        const extracted = extractReadableContent(rawText, contentType, currentUrl);
        return { ok: true, ...extracted };
    } catch (err) {
        const msg = err?.name === 'AbortError' ? 'Timeout saat membuka link.' : (err?.message || 'Gagal membaca halaman.');
        return { ok: false, url: currentUrl, error: msg };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    readWebpageSummary,
    isPrivateIp,
    validatePublicUrl
};
