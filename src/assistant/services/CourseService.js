/**
 * CourseService: Business logic for courses, multi-slot schedules (1:N),
 * per-date schedule overrides, and overlap conflict detection.
 */

const defaultTimeUtil = require('../utils/time');

function normalizeTime(t) {
    if (!t) return t;
    const parts = String(t).trim().split(':');
    if (parts.length >= 2) {
        return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`;
    }
    return t;
}

function isIntervalOverlap(startA, endA, startB, endB) {
    const sA = normalizeTime(startA);
    const eA = normalizeTime(endA);
    const sB = normalizeTime(startB);
    const eB = normalizeTime(endB);
    return sA < eB && sB < eA;
}

class CourseService {
    /**
     * @param {Object} courseRepo
     * @param {Object} [timeUtil]
     */
    constructor(courseRepo, timeUtil = defaultTimeUtil) {
        this.courseRepo = courseRepo;
        this.timeUtil = timeUtil;
    }

    /**
     * Creates a course with 1:N schedule slots and returns course details with conflicts if any
     * @param {Object} input
     * @returns {Promise<Object>}
     */
    async addCourseWithSchedules(input) {
        const {
            name,
            alias = null,
            sks = 3,
            lecturer = null,
            active = 1,
            schedules = []
        } = input;

        const normalizedSchedules = schedules.map(s => ({
            day_of_week: s.day_of_week !== undefined ? s.day_of_week : s.dayOfWeek,
            start_time: normalizeTime(s.start_time || s.startTime),
            end_time: normalizeTime(s.end_time || s.endTime),
            room: s.room || null
        }));

        // Detect any conflicts before creating
        const allConflicts = [];
        for (const slot of normalizedSchedules) {
            const conflicts = await this.detectScheduleConflict({
                dayOfWeek: slot.day_of_week,
                startTime: slot.start_time,
                endTime: slot.end_time
            });
            allConflicts.push(...conflicts);
        }

        const course = await this.courseRepo.createCourse({
            name,
            alias,
            sks,
            lecturer,
            active
        });

        const insertedSchedules = [];
        for (const slot of normalizedSchedules) {
            const inserted = await this.courseRepo.addScheduleSlot(course.id, slot);
            insertedSchedules.push(inserted);
        }

        return {
            ...course,
            schedules: insertedSchedules,
            conflicts: allConflicts
        };
    }

    /**
     * Adds an additional schedule slot to an existing course
     * @param {string|number|Object} courseQuery
     * @param {Object} slot
     * @returns {Promise<Object>}
     */
    async addScheduleSlot(courseQuery, slot) {
        let course = null;
        if (typeof courseQuery === 'object' && courseQuery !== null && courseQuery.id) {
            course = courseQuery;
        } else {
            course = await this.courseRepo.findCourseByQuery(String(courseQuery));
        }

        if (!course) {
            throw new Error(`Course not found: ${courseQuery}`);
        }

        const normalizedSlot = {
            day_of_week: slot.day_of_week !== undefined ? slot.day_of_week : slot.dayOfWeek,
            start_time: normalizeTime(slot.start_time || slot.startTime),
            end_time: normalizeTime(slot.end_time || slot.endTime),
            room: slot.room || null
        };

        const conflicts = await this.detectScheduleConflict({
            dayOfWeek: normalizedSlot.day_of_week,
            startTime: normalizedSlot.start_time,
            endTime: normalizedSlot.end_time
        });

        const inserted = await this.courseRepo.addScheduleSlot(course.id, normalizedSlot);

        return {
            ...inserted,
            course,
            conflicts
        };
    }

    /**
     * Detects overlapping schedule slots across weekly schedules or per-date effective schedules
     * Half-open interval: [start, end)
     * @param {Object} params
     * @returns {Promise<Array<Object>>}
     */
    async detectScheduleConflict(params = {}) {
        const startTime = normalizeTime(params.startTime || params.start_time);
        const endTime = normalizeTime(params.endTime || params.end_time);
        const dateStr = params.date || params.override_date || null;
        const excludeScheduleId = params.excludeScheduleId || params.exclude_schedule_id || null;
        const excludeCourseId = params.excludeCourseId || params.exclude_course_id || null;

        let dayOfWeek = params.dayOfWeek !== undefined ? params.dayOfWeek : params.day_of_week;

        if (dateStr) {
            // When date is specified, conflict detection runs against the effective schedule for that date
            const effective = await this.getEffectiveScheduleForDate(dateStr);
            const conflicts = [];
            for (const slot of effective) {
                if (excludeScheduleId && slot.schedule_id === excludeScheduleId) continue;
                if (excludeCourseId && slot.course_id === excludeCourseId) continue;

                if (isIntervalOverlap(slot.start_time, slot.end_time, startTime, endTime)) {
                    conflicts.push(slot);
                }
            }
            return conflicts;
        }

        // When date is not specified, check recurring weekly schedules
        if (!dayOfWeek) {
            return [];
        }

        const courses = await this.courseRepo.listCourses();
        const conflicts = [];

        for (const course of courses) {
            if (excludeCourseId && course.id === excludeCourseId) continue;
            for (const slot of (course.schedules || [])) {
                if (excludeScheduleId && slot.id === excludeScheduleId) continue;
                if (slot.day_of_week === dayOfWeek) {
                    if (isIntervalOverlap(slot.start_time, slot.end_time, startTime, endTime)) {
                        conflicts.push({
                            ...slot,
                            schedule_id: slot.id,
                            course_id: course.id,
                            name: course.name,
                            course_name: course.name,
                            alias: course.alias,
                            course_alias: course.alias,
                            lecturer: course.lecturer,
                            sks: course.sks
                        });
                    }
                }
            }
        }

        return conflicts;
    }

    /**
     * Prepares schedule override request and detects any conflicts
     * @param {Object} input
     * @returns {Promise<Object>}
     */
    async requestScheduleOverride(input) {
        let course = null;
        const courseId = input.course_id || input.courseId;
        const query = input.courseQuery || courseId;

        if (query) {
            course = await this.courseRepo.findCourseByQuery(String(query));
        }

        if (!course) {
            throw new Error(`Course not found: ${query}`);
        }

        const overrideDate = input.override_date || input.overrideDate || input.date;
        const type = input.type;

        let scheduleId = input.schedule_id || input.scheduleId || null;
        if (!scheduleId && type !== 'extra_class' && overrideDate && course.schedules && course.schedules.length > 0) {
            const dateObj = this.timeUtil.parseDateTimeWib(overrideDate);
            const dayOfWeek = this.timeUtil.getDayOfWeekWib(dateObj);
            const matched = course.schedules.find(s => s.day_of_week === dayOfWeek);
            if (matched) {
                scheduleId = matched.id;
            }
        }

        const newStartTime = normalizeTime(input.new_start_time || input.newStartTime || null);
        const newEndTime = normalizeTime(input.new_end_time || input.newEndTime || null);
        const newRoom = input.new_room || input.newRoom || null;
        const note = input.note || null;

        let conflicts = [];
        if (newStartTime && newEndTime && (type === 'rescheduled' || type === 'extra_class')) {
            conflicts = await this.detectScheduleConflict({
                date: overrideDate,
                startTime: newStartTime,
                endTime: newEndTime,
                excludeScheduleId: type === 'extra_class' ? null : scheduleId
            });
        }

        const payload = {
            course_id: course.id,
            schedule_id: scheduleId,
            override_date: overrideDate,
            type,
            new_start_time: newStartTime,
            new_end_time: newEndTime,
            new_room: newRoom,
            note
        };

        return {
            action: 'schedule_override',
            payload,
            course,
            conflicts
        };
    }

    /**
     * Applies a confirmed schedule override to repository
     * @param {Object} payload
     * @returns {Promise<Object>}
     */
    async applyConfirmedOverride(payload) {
        const p = payload.payload || payload;
        const data = {
            course_id: p.course_id || p.courseId,
            schedule_id: p.schedule_id || p.scheduleId || null,
            override_date: p.override_date || p.overrideDate || p.date,
            type: p.type,
            new_start_time: normalizeTime(p.new_start_time || p.newStartTime || null),
            new_end_time: normalizeTime(p.new_end_time || p.newEndTime || null),
            new_room: p.new_room || p.newRoom || null,
            note: p.note || null
        };
        return await this.courseRepo.createOverride(data);
    }

    /**
     * Applies confirmed course edit
     * @param {Object} payload
     * @returns {Promise<Object>}
     */
    async applyConfirmedCourseEdit(payload) {
        const courseId = payload.course_id || payload.courseId || payload.id;
        if (!courseId) {
            throw new Error('Course ID is required for editing course');
        }

        const updates = {};
        for (const key of ['name', 'alias', 'sks', 'lecturer', 'active']) {
            if (payload[key] !== undefined) {
                updates[key] = payload[key];
            }
        }

        return await this.courseRepo.updateCourse(courseId, updates);
    }

    /**
     * Applies confirmed course delete
     * @param {number|Object} courseId
     * @returns {Promise<Object>}
     */
    async applyConfirmedCourseDelete(courseId) {
        const id = typeof courseId === 'object' && courseId !== null
            ? (courseId.course_id || courseId.courseId || courseId.id)
            : courseId;

        if (!id) {
            throw new Error('Course ID is required for deleting course');
        }

        await this.courseRepo.deleteCourse(id);
        return { success: true, course_id: id };
    }

    /**
     * Returns effective daily schedule for a date (YYYY-MM-DD),
     * merging weekly slots with per-date overrides (cancelled removed, rescheduled replaced, extra_class added),
     * sorted by start_time.
     * @param {string} dateStr
     * @returns {Promise<Array<Object>>}
     */
    async getEffectiveScheduleForDate(dateStr) {
        const dateObj = this.timeUtil.parseDateTimeWib(dateStr);
        const dayOfWeek = this.timeUtil.getDayOfWeekWib(dateObj);

        const courses = await this.courseRepo.listCourses();
        const courseMap = new Map(courses.map(c => [c.id, c]));

        // 1. Gather regular schedules for dayOfWeek
        const effective = [];
        for (const course of courses) {
            for (const s of (course.schedules || [])) {
                if (s.day_of_week === dayOfWeek) {
                    effective.push({
                        id: s.id,
                        schedule_id: s.id,
                        course_id: course.id,
                        name: course.name,
                        course_name: course.name,
                        alias: course.alias,
                        course_alias: course.alias,
                        lecturer: course.lecturer,
                        sks: course.sks,
                        day_of_week: s.day_of_week,
                        start_time: normalizeTime(s.start_time),
                        end_time: normalizeTime(s.end_time),
                        room: s.room,
                        is_override: false
                    });
                }
            }
        }

        // 2. Fetch overrides for dateStr
        const overrides = await this.courseRepo.listOverridesByDate(dateStr);

        for (const override of overrides) {
            if (override.type === 'cancelled') {
                const idx = effective.findIndex(slot =>
                    override.schedule_id ? slot.schedule_id === override.schedule_id : slot.course_id === override.course_id
                );
                if (idx !== -1) {
                    effective.splice(idx, 1);
                }
            } else if (override.type === 'rescheduled') {
                const idx = effective.findIndex(slot =>
                    override.schedule_id ? slot.schedule_id === override.schedule_id : slot.course_id === override.course_id
                );
                if (idx !== -1) {
                    effective[idx].start_time = normalizeTime(override.new_start_time);
                    effective[idx].end_time = normalizeTime(override.new_end_time);
                    if (override.new_room) effective[idx].room = override.new_room;
                    effective[idx].is_override = true;
                    effective[idx].override_type = 'rescheduled';
                    effective[idx].note = override.note || null;
                    effective[idx].override_id = override.id;
                } else {
                    const c = courseMap.get(override.course_id) || (await this.courseRepo.findCourseByQuery(String(override.course_id)));
                    effective.push({
                        id: override.schedule_id || null,
                        schedule_id: override.schedule_id || null,
                        course_id: override.course_id,
                        name: c ? c.name : '',
                        course_name: c ? c.name : '',
                        alias: c ? c.alias : '',
                        course_alias: c ? c.alias : '',
                        lecturer: c ? c.lecturer : null,
                        sks: c ? c.sks : 3,
                        day_of_week: dayOfWeek,
                        start_time: normalizeTime(override.new_start_time),
                        end_time: normalizeTime(override.new_end_time),
                        room: override.new_room || null,
                        is_override: true,
                        override_type: 'rescheduled',
                        note: override.note || null,
                        override_id: override.id
                    });
                }
            } else if (override.type === 'extra_class') {
                const c = courseMap.get(override.course_id) || (await this.courseRepo.findCourseByQuery(String(override.course_id)));
                effective.push({
                    id: override.schedule_id || null,
                    schedule_id: override.schedule_id || null,
                    course_id: override.course_id,
                    name: c ? c.name : '',
                    course_name: c ? c.name : '',
                    alias: c ? c.alias : '',
                    course_alias: c ? c.alias : '',
                    lecturer: c ? c.lecturer : null,
                    sks: c ? c.sks : 3,
                    day_of_week: dayOfWeek,
                    start_time: normalizeTime(override.new_start_time),
                    end_time: normalizeTime(override.new_end_time),
                    room: override.new_room || null,
                    is_override: true,
                    override_type: 'extra_class',
                    note: override.note || null,
                    override_id: override.id
                });
            }
        }

        // 3. Sort by start_time ascending
        effective.sort((a, b) => a.start_time.localeCompare(b.start_time));

        return effective;
    }

    /**
     * Batch-imports courses and weekly schedule slots (e.g. extracted from a KRS photo/PDF).
     * Skips courses that already exist by exact/alias match to avoid duplicates.
     * @param {Array<Object>} coursesInput
     * @returns {Promise<Object>}
     */
    async batchImportCourses(coursesInput = []) {
        if (!Array.isArray(coursesInput) || coursesInput.length === 0) {
            throw new Error('Daftar mata kuliah tidak boleh kosong.');
        }

        const existingCourses = typeof this.courseRepo.listCourses === 'function'
            ? await this.courseRepo.listCourses()
            : [];
        const existingNames = new Set(
            existingCourses.flatMap(c => [c.name, c.alias].filter(Boolean).map(s => String(s).trim().toLowerCase()))
        );

        const imported = [];
        const skipped = [];
        const conflicts = [];

        for (const raw of coursesInput) {
            const name = String(raw?.name || '').trim();
            if (!name) continue;
            const alias = raw?.alias ? String(raw.alias).trim() : null;
            const normName = name.toLowerCase();
            const normAlias = alias ? alias.toLowerCase() : null;

            if (existingNames.has(normName) || (normAlias && existingNames.has(normAlias))) {
                skipped.push({ name, reason: 'Sudah terdaftar sebelumnya' });
                continue;
            }

            const created = await this.addCourseWithSchedules({
                name,
                alias,
                sks: Number(raw?.sks) || 3,
                lecturer: raw?.lecturer ? String(raw.lecturer).trim() : null,
                schedules: Array.isArray(raw?.schedules) ? raw.schedules : []
            });
            existingNames.add(normName);
            if (normAlias) existingNames.add(normAlias);

            imported.push(created);
            if (Array.isArray(created.conflicts) && created.conflicts.length > 0) {
                conflicts.push(...created.conflicts.map(c => ({ forCourse: name, with: c })));
            }
        }

        return {
            ok: true,
            importedCount: imported.length,
            skippedCount: skipped.length,
            imported,
            skipped,
            conflicts
        };
    }
}

module.exports = CourseService;
