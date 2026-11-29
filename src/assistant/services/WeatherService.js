/**
 * WeatherService: Live weather & UV/rain forecast (Open-Meteo, Karawang default)
 * with soft-spoken WhatsApp reminder formatting for pagi, siang, and sore.
 */

const defaultTimeUtil = require('../utils/time');

const DEFAULT_CITY = 'Karawang';
const DEFAULT_LAT = -6.3056;
const DEFAULT_LON = 107.3061;

const WMO_LABELS_ID = {
    0: 'cerah',
    1: 'cerah berawan',
    2: 'berawan sebagian',
    3: 'berawan / mendung',
    45: 'berkabut',
    48: 'berkabut',
    51: 'gerimis ringan',
    53: 'gerimis',
    55: 'gerimis cukup rapat',
    56: 'gerimis dingin',
    57: 'gerimis dingin',
    61: 'hujan ringan',
    63: 'hujan sedang',
    65: 'hujan lebat',
    80: 'hujan lokal ringan',
    81: 'hujan lokal sedang',
    82: 'hujan lokal deras',
    95: 'hujan petir',
    96: 'hujan petir',
    99: 'hujan petir'
};

const SLOT_LABELS = {
    pagi: 'pagi ini',
    siang: 'siang ini',
    sore: 'sore ini'
};

function describeWmoCode(code) {
    return WMO_LABELS_ID[Number(code)] || 'berawan';
}

function isRainWmoCode(code) {
    return Number(code) >= 51;
}

function describeUvLevel(uv) {
    const val = Number(uv);
    if (!Number.isFinite(val) || val < 3) return 'rendah';
    if (val < 6) return 'sedang';
    if (val < 8) return 'tinggi';
    if (val < 11) return 'sangat tinggi';
    return 'ekstrem';
}

function round1(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function stripWaMarkdown(text) {
    return String(text || '')
        .replace(/[`*_~]/g, '')
        .replace(/\r\n/g, '\n')
        .trim();
}

function summarizeRainWindow(rainHours, maxProb) {
    if (rainHours.length === 0) {
        if (maxProb !== null && maxProb >= 35) {
            return {
                willRainToday: false,
                rainSummary: `peluang hujan masih tipis (sekitar ${maxProb}%)`
            };
        }
        return {
            willRainToday: false,
            rainSummary: 'prediksi sisa hari ini aman, belum ada tanda-tanda bakal hujan'
        };
    }

    const first = rainHours[0];
    const last = rainHours[rainHours.length - 1];
    const windowText = first === last ? `sekitar jam ${first} WIB` : `sekitar jam ${first}-${last} WIB`;
    const probText = maxProb !== null ? ` (peluang hingga ${maxProb}%)` : '';
    return {
        willRainToday: true,
        rainSummary: `ada potensi hujan ${windowText}${probText}`
    };
}

class WeatherService {
    /**
     * @param {Object} [options]
     * @param {string} [options.city='Karawang']
     * @param {number} [options.latitude=-6.3056]
     * @param {number} [options.longitude=107.3061]
     * @param {Object|null} [options.geminiClient=null]
     * @param {Function|null} [options.fetchImpl=null]
     * @param {Object} [options.timeUtil]
     */
    constructor(options = {}) {
        this.city = String(options.city || process.env.WEATHER_CITY || DEFAULT_CITY).trim() || DEFAULT_CITY;
        const parsedLat = Number(options.latitude ?? process.env.WEATHER_LAT);
        const parsedLon = Number(options.longitude ?? process.env.WEATHER_LON);
        this.latitude = Number.isFinite(parsedLat) ? parsedLat : DEFAULT_LAT;
        this.longitude = Number.isFinite(parsedLon) ? parsedLon : DEFAULT_LON;
        this.geminiClient = options.geminiClient || null;
        this.fetchImpl = options.fetchImpl || globalThis.fetch;
        this.timeUtil = options.timeUtil || defaultTimeUtil;
    }

    /**
     * Resolves city name to latitude/longitude using Open-Meteo Geocoding API.
     * Falls back to default configured city when empty or matching default.
     * @param {string} [cityQuery]
     * @returns {Promise<Object>}
     */
    async resolveCoordinates(cityQuery) {
        const trimmed = String(cityQuery || '').trim();
        if (!trimmed || trimmed.toLowerCase() === this.city.toLowerCase()) {
            return {
                ok: true,
                city: this.city,
                latitude: this.latitude,
                longitude: this.longitude
            };
        }

        if (typeof this.fetchImpl !== 'function') {
            return { ok: false, error: 'Fetch tidak tersedia.' };
        }

        try {
            const geoUrl = new URL('https://geocoding-api.open-meteo.com/v1/search');
            geoUrl.searchParams.set('name', trimmed);
            geoUrl.searchParams.set('count', '1');
            geoUrl.searchParams.set('language', 'id');
            geoUrl.searchParams.set('format', 'json');

            const res = await this.fetchImpl(geoUrl.toString(), {
                signal: AbortSignal.timeout(10000)
            });
            if (!res.ok) {
                return { ok: false, error: `Geocoding HTTP ${res.status}` };
            }

            const data = await res.json();
            const loc = Array.isArray(data?.results) ? data.results[0] : null;
            if (!loc || !Number.isFinite(Number(loc.latitude)) || !Number.isFinite(Number(loc.longitude))) {
                return { ok: false, error: `Kota "${trimmed}" tidak ditemukan.` };
            }

            return {
                ok: true,
                city: loc.name || trimmed,
                admin1: loc.admin1 || null,
                country: loc.country || null,
                latitude: Number(loc.latitude),
                longitude: Number(loc.longitude)
            };
        } catch (err) {
            return {
                ok: false,
                error: err?.message || `Gagal mencari koordinat kota "${trimmed}".`
            };
        }
    }

    /**
     * Fetches live current weather, remaining-day UV peak, and rain forecast from Open-Meteo.
     * @param {Date|string|number} [nowDate]
     * @param {Object} [options]
     * @param {string} [options.city]
     * @returns {Promise<Object>}
     */
    async getForecast(nowDate = this.timeUtil.getNowWib(), options = {}) {
        if (typeof this.fetchImpl !== 'function') {
            return { ok: false, error: 'Fetch tidak tersedia.' };
        }

        const coords = options?.city
            ? await this.resolveCoordinates(options.city)
            : {
                ok: true,
                city: this.city,
                latitude: this.latitude,
                longitude: this.longitude
            };
        if (!coords.ok) {
            return coords;
        }

        const dateStr = this.timeUtil.formatDateWib(nowDate);
        const timeStr = this.timeUtil.formatTimeWib(nowDate);
        const currentHour = Number(String(timeStr).split(':')[0]) || 0;

        const url = new URL('https://api.open-meteo.com/v1/forecast');
        url.searchParams.set('latitude', String(coords.latitude));
        url.searchParams.set('longitude', String(coords.longitude));
        url.searchParams.set('current', 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,is_day');
        url.searchParams.set('hourly', 'temperature_2m,precipitation_probability,weather_code,uv_index');
        url.searchParams.set('daily', 'weather_code,temperature_2m_max,temperature_2m_min,uv_index_max,precipitation_probability_max');
        url.searchParams.set('timezone', 'Asia/Jakarta');
        url.searchParams.set('forecast_days', '1');

        try {
            const res = await this.fetchImpl(url.toString(), {
                signal: AbortSignal.timeout(10000)
            });
            if (!res.ok) {
                return { ok: false, error: `Open-Meteo HTTP ${res.status}` };
            }

            const data = await res.json();
            const current = data?.current || {};
            const hourly = data?.hourly || {};
            const daily = data?.daily || {};

            const times = Array.isArray(hourly.time) ? hourly.time : [];
            const uvs = Array.isArray(hourly.uv_index) ? hourly.uv_index : [];
            const probs = Array.isArray(hourly.precipitation_probability) ? hourly.precipitation_probability : [];
            const hCodes = Array.isArray(hourly.weather_code) ? hourly.weather_code : [];

            const targetHourPrefix = `${dateStr}T${String(currentHour).padStart(2, '0')}:`;
            const curHourIdx = times.findIndex(t => String(t).startsWith(targetHourPrefix));
            const currentUv = curHourIdx >= 0 ? round1(uvs[curHourIdx]) : null;

            let maxUvRemaining = currentUv ?? 0;
            let peakUvHour = null;
            let maxRainProbRemaining = 0;
            const rainHours = [];

            for (let i = 0; i < times.length; i++) {
                const tStr = String(times[i] || '');
                if (!tStr.startsWith(dateStr)) continue;
                const hh = Number(tStr.slice(11, 13));
                if (!Number.isFinite(hh) || hh < currentHour) continue;

                const uv = Number(uvs[i]);
                if (Number.isFinite(uv) && uv >= maxUvRemaining) {
                    maxUvRemaining = uv;
                    peakUvHour = `${String(hh).padStart(2, '0')}:00`;
                }

                const prob = Number(probs[i]);
                if (Number.isFinite(prob) && prob > maxRainProbRemaining) {
                    maxRainProbRemaining = prob;
                }

                if ((Number.isFinite(prob) && prob >= 50) || isRainWmoCode(hCodes[i])) {
                    rainHours.push(`${String(hh).padStart(2, '0')}:00`);
                }
            }

            const maxUvRounded = round1(maxUvRemaining);
            const rainInfo = summarizeRainWindow(rainHours, Math.round(maxRainProbRemaining));

            return {
                ok: true,
                city: coords.city,
                region: coords.admin1 || null,
                country: coords.country || null,
                dateStr,
                timeStr,
                currentTempC: Number.isFinite(Number(current.temperature_2m)) ? Math.round(Number(current.temperature_2m)) : null,
                feelsLikeC: Number.isFinite(Number(current.apparent_temperature)) ? Math.round(Number(current.apparent_temperature)) : null,
                humidityPct: Number.isFinite(Number(current.relative_humidity_2m)) ? Math.round(Number(current.relative_humidity_2m)) : null,
                currentCondition: describeWmoCode(current.weather_code),
                currentUv,
                maxUvRemaining: maxUvRounded,
                uvLevelRemaining: describeUvLevel(maxUvRounded),
                peakUvHour,
                maxUvToday: round1(daily.uv_index_max?.[0]),
                tempMinC: Number.isFinite(Number(daily.temperature_2m_min?.[0])) ? Math.round(Number(daily.temperature_2m_min[0])) : null,
                tempMaxC: Number.isFinite(Number(daily.temperature_2m_max?.[0])) ? Math.round(Number(daily.temperature_2m_max[0])) : null,
                rainProbMaxRemaining: Math.round(maxRainProbRemaining),
                rainHours,
                willRainToday: rainInfo.willRainToday,
                rainSummary: rainInfo.rainSummary
            };
        } catch (err) {
            return {
                ok: false,
                error: err?.message || 'Gagal mengambil data cuaca.'
            };
        }
    }

    /**
     * Builds a warm, soft-spoken fallback weather message without Markdown.
     * @param {'pagi'|'siang'|'sore'} slot
     * @param {Object} f
     * @returns {string}
     */
    _buildFallbackMessage(slot, f) {
        const slotText = SLOT_LABELS[slot] || 'hari ini';
        const opener = slot === 'pagi' ? 'Pagii' : (slot === 'siang' ? 'Siangg' : 'Soree');
        const tempText = f.currentTempC !== null ? ` sekitar ${f.currentTempC}°C` : '';
        const firstSentence = `${opener}, sekadar ngabarin nih cuaca di ${f.city} ${slotText} lagi ${f.currentCondition}${tempText}.`;

        const tips = [];
        if (f.maxUvRemaining !== null && f.maxUvRemaining >= 6 && slot !== 'sore') {
            tips.push(`Nanti UV index-nya lumayan ${f.uvLevelRemaining} (${f.maxUvRemaining}), jangan lupa pakai sunscreen ya kalau mau keluar biar kulitnya tetap aman.`);
        } else if (f.currentUv !== null && f.currentUv >= 3 && slot !== 'sore') {
            tips.push(`UV-nya lagi di level ${f.uvLevelRemaining} (${f.currentUv}), sempetin pakai sunscreen sama banyak minum air putih ya.`);
        } else if (slot === 'siang' && f.currentTempC !== null && f.currentTempC >= 31) {
            tips.push('Cuacanya lumayan terik, jangan lupa minum air yang cukup ya.');
        }

        const rainSentence = f.willRainToday
            ? `Untuk prediksi sisa hari ini ${f.rainSummary}, jadi siapin payung atau jas hujan sebelum jalan yaa.`
            : `Untuk prediksi cuaca hari ini ${f.rainSummary}, jadi aman kalau kamu mau aktivitas di luar.`;

        return [firstSentence, ...tips, rainSentence].join(' ');
    }

    /**
     * Generates a soft-spoken proactive weather message for pagi/siang/sore.
     * Returns null if live weather fetch fails so the scheduler can retry cleanly.
     * @param {'pagi'|'siang'|'sore'} slot
     * @param {Date|string|number} [nowDate]
     * @returns {Promise<string|null>}
     */
    async formatWeatherReminder(slot = 'pagi', nowDate = this.timeUtil.getNowWib()) {
        const forecast = await this.getForecast(nowDate);
        if (!forecast || !forecast.ok) {
            return null;
        }

        if (this.geminiClient && typeof this.geminiClient.generateTurn === 'function') {
            try {
                const slotText = SLOT_LABELS[slot] || slot;
                const systemInstruction = [
                    'Kamu Niki, asisten pribadi cewek yang soft-spoken, lembut, hangat, perhatian, dan akrab di WhatsApp.',
                    'Tugasmu mengirim kabar cuaca singkat ke user (panggil dirimu "aku" dan user "kamu").',
                    'Aturan wajib:',
                    '- Gaya bahasa santai, lembut, dan mengalir seperti chat WA orang dekat (bukan laporan BMKG/buletin kaku/robot).',
                    '- DILARANG pakai markdown (*, **, _, `). Tulis teks polos saja.',
                    '- Wajib jujur sesuai data JSON: sebutkan kondisi & suhu di kota user, saran sunscreen/berteduh bila UV sedang/tinggi/sangat tinggi/ekstrem, serta prediksi hujan sisa hari ini (kapan kira-kira hujan atau aman tidak hujan).',
                    '- Panjang ideal 2 sampai 4 kalimat saja, hangat dan enak dibaca.'
                ].join('\n');

                const prompt = `Waktu kirim: ${slotText} (${forecast.timeStr} WIB).\nData cuaca real-time:\n${JSON.stringify(forecast)}`;
                const res = await this.geminiClient.generateTurn({
                    systemInstruction,
                    contents: [{ role: 'user', parts: [{ text: prompt }] }]
                });
                const cleaned = stripWaMarkdown(res?.text);
                if (cleaned) {
                    return cleaned;
                }
            } catch {
                // Fall back to warm deterministic template when Gemini is temporarily unavailable
            }
        }

        return this._buildFallbackMessage(slot, forecast);
    }
}

module.exports = WeatherService;
module.exports.describeWmoCode = describeWmoCode;
module.exports.describeUvLevel = describeUvLevel;
