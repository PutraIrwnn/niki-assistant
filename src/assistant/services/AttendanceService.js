/**
 * AttendanceService: Light Attendance Log and Reminder helper for Niki Assistant
 */

const { formatDateWib } = require('../utils/time');

const VALID_STATUSES = ['hadir', 'izin', 'sakit', 'alfa'];

class AttendanceService {
    /**
     * @param {Object} attendanceRepo - AttendanceRepository instance
     * @param {string} [portalUrl] - URL to university portal attendance
     */
    constructor(attendanceRepo, portalUrl = process.env.PORTAL_ABSEN_URL || 'https://sipt2.ubpkarawang.ac.id/apps') {
        if (!attendanceRepo) {
            throw new Error('attendanceRepo is required for AttendanceService');
        }
        this.attendanceRepo = attendanceRepo;
        this.portalUrl = portalUrl || process.env.PORTAL_ABSEN_URL || 'https://sipt2.ubpkarawang.ac.id/apps';
    }

    /**
     * Formats reminder text with portal link and quick reply instructions
     * @param {string} courseName
     * @param {string} startTime
     * @param {string} room
     * @returns {string}
     */
    formatAttendanceReminderText(courseName, startTime, room) {
        const roomPart = room ? ` di ${room}` : '';
        const timePart = startTime ? ` jam ${startTime}` : '';
        return [
            `Haloo, jangan lupa absen kelas ${courseName || 'kuliah'}${timePart}${roomPart} ya.`,
            `Link portalnya di sini: ${this.portalUrl}`,
            `Kalau udah, kabari aja dengan balas hadir, izin, atau sakit biar aku catat.`
        ].join('\n');
    }

    /**
     * Logs attendance status
     * @param {Object} input
     * @param {number} [input.courseId]
     * @param {number} [input.course_id]
     * @param {string} [input.date]
     * @param {string} [input.log_date]
     * @param {string} input.status - hadir | izin | sakit | alfa
     * @param {string} [input.note]
     * @returns {Promise<Object>}
     */
    async logAttendance(input = {}) {
        const rawStatus = input.status;
        if (!rawStatus || typeof rawStatus !== 'string') {
            throw new Error(`Invalid status: ${rawStatus}. Must be one of: ${VALID_STATUSES.join(', ')}`);
        }

        const normalizedStatus = rawStatus.toLowerCase().trim();
        if (!VALID_STATUSES.includes(normalizedStatus)) {
            throw new Error(`Invalid status: ${rawStatus}. Must be one of: ${VALID_STATUSES.join(', ')}`);
        }

        const courseId = input.course_id !== undefined ? input.course_id : (input.courseId !== undefined ? input.courseId : null);
        const logDate = input.log_date || input.date || formatDateWib();

        return await this.attendanceRepo.upsertLog({
            course_id: courseId,
            log_date: logDate,
            status: normalizedStatus,
            note: input.note || null
        });
    }

    /**
     * Lists attendance logs for a date range
     * @param {string} startDate
     * @param {string} endDate
     * @param {number} [courseId=null]
     * @returns {Promise<Array<Object>>}
     */
    async listAttendanceByDateRange(startDate, endDate, courseId = null) {
        if (!startDate || !endDate) {
            throw new Error('startDate and endDate are required');
        }
        return await this.attendanceRepo.listByDateRange(startDate, endDate, courseId);
    }
}

module.exports = AttendanceService;
