/**
 * Time and timezone utilities for Niki Assistant (Asia/Jakarta / WIB)
 */

const DEFAULT_TIMEZONE = process.env.TIMEZONE || 'Asia/Jakarta';

const DAY_NAMES_ID = ['', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu', 'Minggu'];
const MONTH_SHORT_ID = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

const DAY_MAP = {
    Mon: 1, // Senin
    Tue: 2, // Selasa
    Wed: 3, // Rabu
    Thu: 4, // Kamis
    Fri: 5, // Jumat
    Sat: 6, // Sabtu
    Sun: 7  // Minggu
};

/**
 * Returns current Date object
 * @returns {Date}
 */
function getNowWib() {
    return new Date();
}

/**
 * Formats a Date object or timestamp as YYYY-MM-DD in the target timezone (default Asia/Jakarta)
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [tz=DEFAULT_TIMEZONE]
 * @returns {string} YYYY-MM-DD
 */
function formatDateWib(date = new Date(), tz = DEFAULT_TIMEZONE) {
    const d = date instanceof Date ? date : new Date(date);
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(d);
}

/**
 * Formats a Date object or timestamp as HH:mm in the target timezone (default Asia/Jakarta)
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [tz=DEFAULT_TIMEZONE]
 * @returns {string} HH:mm
 */
function formatTimeWib(date = new Date(), tz = DEFAULT_TIMEZONE) {
    const d = date instanceof Date ? date : new Date(date);
    return new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).format(d);
}

/**
 * Returns Indonesian daypart label ('pagi'|'siang'|'sore'|'malam') in WIB
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [tz=DEFAULT_TIMEZONE]
 * @returns {string}
 */
function getDaypartWib(date = new Date(), tz = DEFAULT_TIMEZONE) {
    const [hh] = formatTimeWib(date, tz).split(':');
    const hour = Number(hh);
    if (hour >= 4 && hour < 11) return 'pagi';
    if (hour >= 11 && hour < 15) return 'siang';
    if (hour >= 15 && hour < 18) return 'sore';
    return 'malam';
}

/**
 * Returns ISO weekday number (1 = Senin, 7 = Minggu) in the target timezone (default Asia/Jakarta)
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [tz=DEFAULT_TIMEZONE]
 * @returns {number} 1..7
 */
function getDayOfWeekWib(date = new Date(), tz = DEFAULT_TIMEZONE) {
    const d = date instanceof Date ? date : new Date(date);
    const shortDay = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short'
    }).format(d);
    return DAY_MAP[shortDay] || 1;
}

/**
 * Parses date string in WIB (e.g. 'YYYY-MM-DD HH:mm' or 'YYYY-MM-DD') to UTC Date object (+07:00)
 * @param {string|Date} input
 * @returns {Date}
 */
function parseDateTimeWib(input) {
    if (input instanceof Date) {
        return input;
    }
    if (typeof input !== 'string') {
        return new Date(input);
    }

    const trimmed = input.trim();
    // If string already includes timezone indicator ('Z' or '+HH:mm' or '-HH:mm'), parse directly
    if (/Z$|[+-]\d{2}:\d{2}$/.test(trimmed)) {
        return new Date(trimmed);
    }

    // YYYY-MM-DD HH:mm:ss
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
        return new Date(`${trimmed.replace(' ', 'T')}+07:00`);
    }

    // YYYY-MM-DD HH:mm
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(trimmed)) {
        return new Date(`${trimmed.replace(' ', 'T')}:00+07:00`);
    }

    // YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        return new Date(`${trimmed}T00:00:00+07:00`);
    }

    return new Date(trimmed);
}

/**
 * Adds minutes to a Date object, returning a new Date object
 * @param {Date|string|number} date
 * @param {number} minutes
 * @returns {Date}
 */
function addMinutes(date, minutes) {
    const d = date instanceof Date ? date : new Date(date);
    return new Date(d.getTime() + minutes * 60 * 1000);
}

/**
 * Adds calendar days to a YYYY-MM-DD date string safely in UTC calendar math.
 * @param {string} ymd
 * @param {number} days
 * @returns {string} YYYY-MM-DD
 */
function addDaysToYmd(ymd, days) {
    const [y, m, d] = String(ymd).split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d + days));
    const yyyy = utc.getUTCFullYear();
    const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(utc.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

function formatCalendarSlot(ymd, weekdayNum, diffFromToday) {
    const [, mm, dd] = ymd.split('-').map(Number);
    const dayName = DAY_NAMES_ID[weekdayNum] || '';
    const monthName = MONTH_SHORT_ID[mm] || '';
    let tag = '';
    if (diffFromToday === 0) tag = ', hari ini';
    else if (diffFromToday === 1) tag = ', besok';
    else if (diffFromToday === 2) tag = ', lusa';
    else if (diffFromToday === -1) tag = ', kemarin';
    else if (diffFromToday < -1) tag = ', sudah lewat';
    return `${dayName} ${dd} ${monthName} (${ymd}${tag})`;
}

/**
 * Builds Monday-Sunday calendar lines for current week and next week in WIB.
 * @param {Date|string|number} [date=new Date()]
 * @param {string} [tz=DEFAULT_TIMEZONE]
 * @returns {{ mondayYmd: string, thisWeekLine: string, nextWeekLine: string }}
 */
function buildWeekCalendarWib(date = new Date(), tz = DEFAULT_TIMEZONE) {
    const todayYmd = formatDateWib(date, tz);
    const dayNum = getDayOfWeekWib(date, tz); // 1=Senin .. 7=Minggu
    const mondayOffset = 1 - dayNum;
    const mondayYmd = addDaysToYmd(todayYmd, mondayOffset);

    const thisWeek = [];
    const nextWeek = [];
    for (let i = 0; i < 7; i++) {
        const curYmd = addDaysToYmd(mondayYmd, i);
        const diffThis = mondayOffset + i;
        thisWeek.push(formatCalendarSlot(curYmd, i + 1, diffThis));

        const nextYmd = addDaysToYmd(mondayYmd, i + 7);
        const diffNext = mondayOffset + i + 7;
        nextWeek.push(formatCalendarSlot(nextYmd, i + 1, diffNext));
    }

    return {
        mondayYmd,
        thisWeekLine: thisWeek.join(' | '),
        nextWeekLine: nextWeek.join(' | ')
    };
}

module.exports = {
    DEFAULT_TIMEZONE,
    DAY_NAMES_ID,
    getNowWib,
    formatDateWib,
    formatTimeWib,
    getDaypartWib,
    getDayOfWeekWib,
    parseDateTimeWib,
    addMinutes,
    addDaysToYmd,
    buildWeekCalendarWib
};
