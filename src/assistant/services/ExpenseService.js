/**
 * ExpenseService: Business logic for logging and summarizing daily expenses in IDR/WIB
 */

const defaultTimeUtil = require('../utils/time');

function formatRupiah(amount) {
    const num = Math.round(Number(amount) || 0);
    return `Rp ${num.toLocaleString('id-ID')}`;
}

class ExpenseService {
    /**
     * @param {Object} expenseRepo
     * @param {Object} [timeUtil]
     */
    constructor(expenseRepo, timeUtil = defaultTimeUtil) {
        if (!expenseRepo) {
            throw new Error('expenseRepo is required for ExpenseService');
        }
        this.expenseRepo = expenseRepo;
        this.timeUtil = timeUtil;
    }

    async logExpense({ amount, category = 'lainnya', description, spentAt = null, spent_at = null, source = 'chat' } = {}) {
        const parsedAmount = Math.round(Number(amount));
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
            throw new Error('Nominal pengeluaran harus berupa angka lebih dari 0.');
        }
        const desc = String(description || '').trim();
        if (!desc) {
            throw new Error('Keterangan pengeluaran wajib diisi.');
        }

        const rawTime = spentAt ?? spent_at ?? null;
        const spentDate = rawTime
            ? this.timeUtil.parseDateTimeWib(rawTime)
            : this.timeUtil.getNowWib();
        if (!spentDate || Number.isNaN(spentDate.getTime())) {
            throw new Error('Format waktu pengeluaran tidak valid.');
        }

        const created = await this.expenseRepo.createExpense({
            amount: parsedAmount,
            category: category || 'lainnya',
            description: desc,
            spent_at: spentDate,
            source
        });

        return {
            ...created,
            amount_formatted: formatRupiah(parsedAmount),
            spent_at_wib: `${this.timeUtil.formatDateWib(spentDate)} ${this.timeUtil.formatTimeWib(spentDate)} WIB`
        };
    }

    _resolveRange({ period = 'month', startDate = null, endDate = null } = {}) {
        const now = this.timeUtil.getNowWib();
        const todayStr = this.timeUtil.formatDateWib(now);

        if (period === 'custom' && startDate && endDate) {
            const startStr = String(startDate).trim().slice(0, 10);
            const endStr = String(endDate).trim().slice(0, 10);
            return {
                start: this.timeUtil.parseDateTimeWib(`${startStr} 00:00:00`),
                end: this.timeUtil.parseDateTimeWib(`${endStr} 23:59:59`),
                label: `${startStr} s/d ${endStr}`
            };
        }

        if (period === 'today') {
            return {
                start: this.timeUtil.parseDateTimeWib(`${todayStr} 00:00:00`),
                end: this.timeUtil.parseDateTimeWib(`${todayStr} 23:59:59`),
                label: `Hari ini (${todayStr})`
            };
        }

        if (period === 'week') {
            const weekAgo = this.timeUtil.addMinutes(this.timeUtil.parseDateTimeWib(`${todayStr} 00:00:00`), -6 * 24 * 60);
            return {
                start: weekAgo,
                end: this.timeUtil.parseDateTimeWib(`${todayStr} 23:59:59`),
                label: `7 hari terakhir s/d ${todayStr}`
            };
        }

        // Default: current WIB calendar month
        const monthPrefix = todayStr.slice(0, 7);
        const [year, month] = monthPrefix.split('-').map(Number);
        const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
        return {
            start: this.timeUtil.parseDateTimeWib(`${monthPrefix}-01 00:00:00`),
            end: this.timeUtil.parseDateTimeWib(`${monthPrefix}-${String(lastDay).padStart(2, '0')} 23:59:59`),
            label: `Bulan ${monthPrefix}`
        };
    }

    async getSummary({ period = 'month', start_date = null, end_date = null, startDate = null, endDate = null, category = null } = {}) {
        const range = this._resolveRange({
            period,
            startDate: startDate ?? start_date,
            endDate: endDate ?? end_date
        });

        const rows = await this.expenseRepo.listByDateRange(range.start, range.end, category, 100);
        let total = 0;
        const byCategoryMap = {};

        const items = (rows || []).map(row => {
            const amt = Number(row.amount) || 0;
            total += amt;
            const cat = row.category || 'lainnya';
            byCategoryMap[cat] = (byCategoryMap[cat] || 0) + amt;

            const d = row.spent_at instanceof Date ? row.spent_at : this.timeUtil.parseDateTimeWib(row.spent_at);
            const spentWib = d && !Number.isNaN(d.getTime())
                ? `${this.timeUtil.formatDateWib(d)} ${this.timeUtil.formatTimeWib(d)} WIB`
                : null;

            return {
                id: row.id,
                amount: amt,
                amount_formatted: formatRupiah(amt),
                category: cat,
                description: row.description,
                spent_at_wib: spentWib
            };
        });

        const byCategory = Object.entries(byCategoryMap)
            .sort((a, b) => b[1] - a[1])
            .map(([cat, amt]) => ({ category: cat, amount: amt, formatted: formatRupiah(amt) }));

        return {
            period: range.label,
            count: items.length,
            total_amount: total,
            total_formatted: formatRupiah(total),
            by_category: byCategory,
            items: items.slice(0, 15)
        };
    }

    async deleteExpense(id) {
        if (!id) return false;
        return await this.expenseRepo.deleteById(id);
    }
}

module.exports = ExpenseService;
module.exports.formatRupiah = formatRupiah;
