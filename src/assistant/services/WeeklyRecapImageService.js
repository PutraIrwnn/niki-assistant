/**
 * WeeklyRecapImageService: Renders a dark-mode weekly summary PNG card
 * (tasks completed/open, expenses breakdown, and attendance) using SVG + sharp.
 */

const sharp = require('sharp');
const defaultTimeUtil = require('../utils/time');

function escapeXml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function formatRupiahCompact(amount) {
    const n = Math.round(Number(amount) || 0);
    return `Rp ${n.toLocaleString('id-ID')}`;
}

class WeeklyRecapImageService {
    /**
     * @param {Object} deps
     */
    constructor({
        taskService = null,
        expenseService = null,
        attendanceService = null,
        timeUtil = defaultTimeUtil,
        renderer = null
    } = {}) {
        this.taskService = taskService;
        this.expenseService = expenseService;
        this.attendanceService = attendanceService;
        this.timeUtil = timeUtil;
        this.renderer = renderer || ((svgStr) => sharp(Buffer.from(svgStr)).png().toBuffer());
    }

    async collectStats(nowDate = this.timeUtil.getNowWib()) {
        const endStr = this.timeUtil.formatDateWib(nowDate);
        const startDate = new Date(nowDate.getTime() - 6 * 24 * 60 * 60 * 1000);
        const startStr = this.timeUtil.formatDateWib(startDate);

        // Tasks
        let allTasks = [];
        if (typeof this.taskService?.listOpenTasks === 'function') {
            allTasks = await this.taskService.listOpenTasks({ includeCompleted: true }).catch(() => []);
        } else if (this.taskService?.taskRepo && typeof this.taskService.taskRepo.listTasks === 'function') {
            allTasks = await this.taskService.taskRepo.listTasks().catch(() => []);
        }
        const doneCount = allTasks.filter(t => t.status === 'selesai').length;
        const openCount = allTasks.filter(t => t.status !== 'selesai').length;
        const totalTasks = doneCount + openCount;
        const taskPct = totalTasks > 0 ? Math.round((doneCount / totalTasks) * 100) : 100;

        // Expenses (7 days)
        let expenseSummary = { total: 0, count: 0, byCategory: [] };
        if (typeof this.expenseService?.getSummary === 'function') {
            expenseSummary = await this.expenseService.getSummary({
                period: 'custom',
                start_date: startStr,
                end_date: endStr
            }).catch(() => ({ total: 0, count: 0, byCategory: [] }));
        }

        // Attendance (7 days)
        let attLogs = [];
        if (typeof this.attendanceService?.listAttendanceByDateRange === 'function') {
            attLogs = await this.attendanceService.listAttendanceByDateRange(startStr, endStr).catch(() => []);
        }
        const attCounts = { hadir: 0, izin: 0, sakit: 0, alfa: 0 };
        for (const l of (attLogs || [])) {
            const st = String(l.status || '').toLowerCase();
            if (st in attCounts) attCounts[st]++;
        }

        return {
            startStr,
            endStr,
            tasks: { doneCount, openCount, totalTasks, taskPct },
            expenses: {
                total: Number(expenseSummary.total || 0),
                count: Number(expenseSummary.count || 0),
                byCategory: Array.isArray(expenseSummary.byCategory) ? expenseSummary.byCategory.slice(0, 4) : []
            },
            attendance: attCounts
        };
    }

    buildSvg(stats) {
        const barWidth = Math.max(8, Math.round((stats.tasks.taskPct / 100) * 320));
        const cats = stats.expenses.byCategory;
        const maxCat = cats.reduce((m, c) => Math.max(m, Number(c.total || 0)), 1);

        const catRows = cats.length > 0
            ? cats.map((c, idx) => {
                const y = 326 + idx * 42;
                const w = Math.max(10, Math.round((Number(c.total || 0) / maxCat) * 280));
                return `
                    <text x="48" y="${y}" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="14">${escapeXml(c.category || 'lainnya')}</text>
                    <text x="752" y="${y}" text-anchor="end" fill="#e2e8f0" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" font-weight="bold">${escapeXml(formatRupiahCompact(c.total))}</text>
                    <rect x="200" y="${y - 12}" width="280" height="12" rx="6" fill="#1e293b"/>
                    <rect x="200" y="${y - 12}" width="${w}" height="12" rx="6" fill="#38bdf8"/>
                `;
            }).join('')
            : `<text x="48" y="340" fill="#64748b" font-family="DejaVu Sans, Arial, sans-serif" font-size="14">Belum ada catatan pengeluaran minggu ini.</text>`;

        return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="800" height="520" viewBox="0 0 800 520">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#22d3ee"/>
      <stop offset="100%" stop-color="#10b981"/>
    </linearGradient>
  </defs>
  <rect width="800" height="520" rx="20" fill="url(#bg)"/>
  <text x="40" y="54" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold">Niki Weekly Recap</text>
  <text x="40" y="78" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="14">Periode ${escapeXml(stats.startStr)} s/d ${escapeXml(stats.endStr)} (WIB)</text>

  <!-- Card 1: Tasks -->
  <rect x="36" y="102" width="356" height="136" rx="14" fill="#1e293b" stroke="#334155" stroke-width="1"/>
  <text x="56" y="132" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="bold">PROGRES TUGAS</text>
  <text x="56" y="170" fill="#f8fafc" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold">${stats.tasks.doneCount} / ${stats.tasks.totalTasks} Selesai</text>
  <text x="56" y="194" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="13">${stats.tasks.openCount} tugas masih aktif</text>
  <rect x="56" y="210" width="316" height="10" rx="5" fill="#0f172a"/>
  <rect x="56" y="210" width="${Math.min(316, barWidth)}" height="10" rx="5" fill="url(#accent)"/>

  <!-- Card 2: Attendance -->
  <rect x="408" y="102" width="356" height="136" rx="14" fill="#1e293b" stroke="#334155" stroke-width="1"/>
  <text x="428" y="132" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="bold">PRESENSI KULIAH</text>
  <text x="428" y="170" fill="#10b981" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold">${stats.attendance.hadir} Hadir</text>
  <text x="428" y="202" fill="#cbd5e1" font-family="DejaVu Sans, Arial, sans-serif" font-size="14">Izin: ${stats.attendance.izin}   |   Sakit: ${stats.attendance.sakit}   |   Alfa: ${stats.attendance.alfa}</text>

  <!-- Card 3: Expenses -->
  <rect x="36" y="256" width="728" height="228" rx="14" fill="#1e293b" stroke="#334155" stroke-width="1"/>
  <text x="56" y="286" fill="#94a3b8" font-family="DejaVu Sans, Arial, sans-serif" font-size="13" font-weight="bold">PENGELUARAN 7 HARI TERAKHIR</text>
  <text x="744" y="288" text-anchor="end" fill="#22d3ee" font-family="DejaVu Sans, Arial, sans-serif" font-size="20" font-weight="bold">${escapeXml(formatRupiahCompact(stats.expenses.total))} (${stats.expenses.count}x)</text>
  ${catRows}
</svg>`;
    }

    async generateRecapImage(nowDate = this.timeUtil.getNowWib()) {
        const stats = await this.collectStats(nowDate);
        const svg = this.buildSvg(stats);
        const pngBuffer = await this.renderer(svg);
        const caption = [
            `Rekap Mingguan (${stats.startStr} s/d ${stats.endStr}):`,
            `- Tugas selesai: ${stats.tasks.doneCount}/${stats.tasks.totalTasks} (${stats.tasks.openCount} masih aktif)`,
            `- Pengeluaran: ${formatRupiahCompact(stats.expenses.total)} (${stats.expenses.count} transaksi)`,
            `- Presensi: Hadir ${stats.attendance.hadir}, Izin ${stats.attendance.izin}, Sakit ${stats.attendance.sakit}, Alfa ${stats.attendance.alfa}`
        ].join('\n');

        return { pngBuffer, caption, stats };
    }
}

module.exports = WeeklyRecapImageService;
