/**
 * NikiBootstrap: Composition root wiring repositories, domain services,
 * GeminiClient, NikiOrchestrator, and NikiScheduler for Niki Personal Assistant.
 */

const path = require('node:path');
const { normalizePhone } = require('./utils/ownerGate');

const CourseRepository = require('./repositories/CourseRepository');
const TaskRepository = require('./repositories/TaskRepository');
const NoteRepository = require('./repositories/NoteRepository');
const AttendanceRepository = require('./repositories/AttendanceRepository');
const MaterialRepository = require('./repositories/MaterialRepository');
const ReminderRepository = require('./repositories/ReminderRepository');
const PendingActionRepository = require('./repositories/PendingActionRepository');
const ChatHistoryRepository = require('./repositories/ChatHistoryRepository');
const MemoryRepository = require('./repositories/MemoryRepository');
const ExpenseRepository = require('./repositories/ExpenseRepository');

const CourseService = require('./services/CourseService');
const TaskService = require('./services/TaskService');
const NoteService = require('./services/NoteService');
const AttendanceService = require('./services/AttendanceService');
const MaterialVaultService = require('./services/MaterialVaultService');
const ReminderService = require('./services/ReminderService');
const MemoryService = require('./services/MemoryService');
const ExpenseService = require('./services/ExpenseService');
const WeatherService = require('./services/WeatherService');
const SkillManagerService = require('./services/SkillManagerService');
const SelfUpgradeService = require('./services/SelfUpgradeService');
const AccessControlService = require('./services/AccessControlService');
const PrimaryInboxMonitorService = require('./services/PrimaryInboxMonitorService');

const GeminiClient = require('./ai/GeminiClient');
const NikiOrchestrator = require('./NikiOrchestrator');
const NikiScheduler = require('./scheduler/NikiScheduler');

function createNikiAssistant(dbPool, env = process.env, overrides = {}) {
    const storageDir = env.STORAGE_DIR || path.resolve(process.cwd(), 'storage', 'materials');
    const skillsDir = env.SKILLS_DIR || path.resolve(process.cwd(), 'storage', 'skills');
    const backupsDir = env.BACKUPS_DIR || path.resolve(process.cwd(), 'storage', 'backups');
    const accessListPath = env.ACCESS_LIST_PATH || path.resolve(process.cwd(), 'storage', 'access_list.json');
    const primaryInboxPath = env.PRIMARY_INBOX_PATH || path.resolve(process.cwd(), 'storage', 'primary_inbox.json');
    const isTestEnv = env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    const portalUrl = env.PORTAL_ABSEN_URL || 'https://sipt2.ubpkarawang.ac.id/apps';
    const rawOwner = env.OWNER_JID || env.ASSISTANT_OWNER_JID || '';
    const ownerDigits = normalizePhone(rawOwner);
    const ownerJid = ownerDigits ? `${ownerDigits}@s.whatsapp.net` : null;

    const courseRepo = new CourseRepository(dbPool);
    const taskRepo = new TaskRepository(dbPool);
    const noteRepo = new NoteRepository(dbPool);
    const attendanceRepo = new AttendanceRepository(dbPool);
    const materialRepo = new MaterialRepository(dbPool);
    const reminderRepo = new ReminderRepository(dbPool);
    const pendingRepo = new PendingActionRepository(dbPool);
    const historyRepo = new ChatHistoryRepository(dbPool);
    const memoryRepo = new MemoryRepository(dbPool);
    const expenseRepo = new ExpenseRepository(dbPool);

    memoryRepo.ensureTable().catch(() => {});
    expenseRepo.ensureTable().catch(() => {});

    const courseService = new CourseService(courseRepo);
    const taskService = new TaskService(taskRepo, reminderRepo);
    const noteService = new NoteService(noteRepo);
    const attendanceService = new AttendanceService(attendanceRepo, portalUrl);
    const materialVaultService = new MaterialVaultService(materialRepo, storageDir);
    const reminderService = new ReminderService(reminderRepo);
    const memoryService = new MemoryService(memoryRepo);
    const expenseService = new ExpenseService(expenseRepo);

    const geminiClient = overrides.geminiClient || new GeminiClient({
        apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY
    });

    const weatherService = overrides.weatherService || new WeatherService({
        geminiClient,
        city: env.WEATHER_CITY,
        latitude: env.WEATHER_LAT,
        longitude: env.WEATHER_LON
    });

    const { performWebSearch } = require('./utils/webSearch');
    const { readWebpageSummary } = require('./utils/webReader');

    const skillManagerService = overrides.skillManagerService || new SkillManagerService({
        skillsDir,
        projectRoot: process.cwd(),
        webSearcher: performWebSearch,
        webReader: readWebpageSummary
    });
    skillManagerService.ensureLoaded().catch(() => {});

    const selfUpgradeService = overrides.selfUpgradeService || new SelfUpgradeService({
        projectRoot: process.cwd(),
        backupsDir,
        enableProcessRestart: !isTestEnv && env.ENABLE_SELF_RESTART !== 'false',
        pm2AppName: env.PM2_APP_NAME || 'niki'
    });

    const accessControlService = overrides.accessControlService || new AccessControlService({
        filePath: accessListPath
    });
    accessControlService.ensureLoaded().catch(() => {});

    const primaryInboxMonitor = overrides.primaryInboxMonitor || new PrimaryInboxMonitorService({
        filePath: primaryInboxPath,
        geminiClient,
        pendingRepo,
        taskService,
        reminderService,
        noteService,
        ownerJid
    });
    primaryInboxMonitor.ensureLoaded().catch(() => {});

    const orchestrator = new NikiOrchestrator({
        geminiClient,
        pendingRepo,
        historyRepo,
        courseService,
        taskService,
        noteService,
        attendanceService,
        materialVaultService,
        reminderService,
        memoryService,
        expenseService,
        weatherService,
        skillManagerService,
        selfUpgradeService,
        accessControlService,
        primaryInboxMonitor
    });

    const nikiScheduler = new NikiScheduler({
        ownerJid,
        reminderRepo,
        courseService,
        taskService,
        attendanceService,
        materialVaultService,
        weatherService
    });

    const nikiAssistant = {
        async hasActivePending(chatJid) {
            return orchestrator.hasActivePending(chatJid);
        },
        async resolveGuest(msg) {
            return accessControlService.resolveGuestForMessage(msg);
        },
        async handleIncoming(sock, msg, ctx = {}) {
            const chatJid = ctx.chatJid || msg?.key?.remoteJid;
            return orchestrator.handleUserTurn({
                chatJid,
                text: ctx.text || '',
                quotedStanzaId: ctx.quotedStanzaId || null,
                quotedText: ctx.quotedText || null,
                isForwarded: Boolean(ctx.isForwarded),
                isGroup: Boolean(ctx.isGroup),
                mediaSummary: Array.isArray(ctx.mediaSummary) ? ctx.mediaSummary : [],
                media: ctx.media || null,
                runUtilityCommand: typeof ctx.runUtilityCommand === 'function' ? ctx.runUtilityCommand : null,
                senderRole: ctx.senderRole || 'owner',
                guestProfile: ctx.guestProfile || null,
                waMessageId: msg?.key?.id || null
            });
        }
    };

    return {
        nikiAssistant,
        nikiScheduler,
        orchestrator,
        skillManagerService,
        selfUpgradeService,
        accessControlService,
        primaryInboxMonitor
    };
}

module.exports = {
    createNikiAssistant
};
