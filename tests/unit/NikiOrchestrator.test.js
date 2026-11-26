const test = require("node:test");
const assert = require("node:assert/strict");
const NikiOrchestrator = require("../../src/assistant/NikiOrchestrator");
const GeminiClient = require("../../src/assistant/ai/GeminiClient");
const PendingActionRepository = require("../../src/assistant/repositories/PendingActionRepository");
const ChatHistoryRepository = require("../../src/assistant/repositories/ChatHistoryRepository");
const { getToolDeclarations } = require("../../src/assistant/ai/nikiTools");

test("NikiOrchestrator gates edits/deletes via pending_actions and expires stale/non-affirmative turns", async () => {
  const pendingStore = [];
  let pId = 1,
    deletedTaskId = null;
  const pendingRepo = {
    async create(d) {
      const r = { id: pId++, status: "pending", ...d };
      pendingStore.push(r);
      return r;
    },
    async findActive(chatJid, now) {
      return (
        pendingStore.find(
          (p) =>
            p.chat_jid === chatJid &&
            p.status === "pending" &&
            new Date(p.expires_at) > now,
        ) || null
      );
    },
    async resolve(id, status) {
      const p = pendingStore.find((x) => x.id === id);
      if (p) p.status = status;
    },
  };
  const historyRepo = {
    async listRecent() {
      return [];
    },
    async append() {},
  };
  const fakeGemini = {
    async generateTurn({ contents }) {
      const last = JSON.stringify(contents[contents.length - 1]);
      if (last.includes("pendingConfirmation")) {
        return { text: "Yakin hapus Tugas Algo?", functionCalls: [] };
      }
      if (last.includes("hapus tugas Algo")) {
        return {
          functionCalls: [
            {
              name: "request_delete_task",
              args: { task_id: 7, reason: "user minta hapus" },
            },
          ],
          rawContent: { role: "model", parts: [] },
        };
      }
      return {
        text: "Oke bro, aman.",
        functionCalls: [],
        rawContent: { role: "model", parts: [] },
      };
    },
  };
  const services = {
    taskService: {
      async getUpcomingTasks() {
        return [{ id: 7, title: "Tugas Algo" }];
      },
      async applyConfirmedTaskDelete(id) {
        deletedTaskId = id;
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService: {},
  };

  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo,
    historyRepo,
    ...services,
  });

  // 1. Delete request creates pending action without deleting yet
  const r1 = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "hapus tugas Algo",
  });
  assert.equal(deletedTaskId, null);
  assert.equal(pendingStore.length, 1);
  assert.match(r1.text, /konfirmasi|yakin/i);

  // 2. Non-affirmative reply cancels pending action and does NOT delete
  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "eh jadwal besok apa?",
  });
  assert.equal(deletedTaskId, null);
  assert.equal(pendingStore[0].status, "cancelled");

  // 3. New delete + explicit affirmative executes delete
  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "hapus tugas Algo",
  });
  const r3 = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "iya hapus aja",
  });
  assert.equal(deletedTaskId, 7);
  assert.match(r3.text, /berhasil|dihapus/i);
});

test("NikiOrchestrator resolves quoted reminder stanzaId for swipe-reply done/snooze", async () => {
  let doneReminderId = null;
  const reminderService = {
    async findByWaMessageId(id) {
      return id === "MSG-99"
        ? { id: 42, task_id: 10, message_preview: "Makalah AI" }
        : null;
    },
    async markReminderDone(id) {
      doneReminderId = id;
    },
  };
  let calls = 0;
  const fakeGemini = {
    async generateTurn({ contents }) {
      calls++;
      if (calls === 1) {
        assert.match(JSON.stringify(contents), /Makalah AI/);
        return {
          functionCalls: [
            {
              name: "complete_task_or_reminder",
              args: { reminder_id: 42, task_id: 10 },
            },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "complete_task_or_reminder",
                  args: { reminder_id: 42, task_id: 10 },
                },
              },
            ],
          },
        };
      }
      return {
        text: "Mantap, Makalah AI udah ditandai kelar!",
        functionCalls: [],
      };
    },
  };
  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
      async markTaskDone() {},
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService,
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "udah beres",
    quotedStanzaId: "MSG-99",
  });
  assert.equal(doneReminderId, 42);
  assert.match(res.text, /Makalah AI/);
});

test("GeminiClient retries on 503/500 with backoff and falls back on 429/404", async () => {
  const calls = [];
  const sleepCalls = [];
  const mockAi = {
    models: {
      async generateContent({ model }) {
        calls.push(model);
        if (calls.length === 1) {
          const err = new Error("Service Unavailable");
          err.status = 503;
          throw err;
        }
        if (calls.length === 2) {
          const err = new Error("Resource Exhausted");
          err.status = 429;
          throw err;
        }
        if (calls.length === 3) {
          const err = new Error("Not Found");
          err.status = 404;
          throw err;
        }
        return {
          text: "Halo dari fallback!",
          functionCalls: [],
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Halo dari fallback!" }],
              },
            },
          ],
        };
      },
    },
  };

  const client = new GeminiClient({
    apiKey: "test-key",
    models: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
    aiClient: mockAi,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  const result = await client.generateTurn({
    systemInstruction: "You are Niki",
    contents: [{ role: "user", parts: [{ text: "hai" }] }],
  });

  assert.equal(result.text, "Halo dari fallback!");
  assert.deepEqual(calls, [
    "gemini-2.5-flash", // 503 -> retry same model after backoff
    "gemini-2.5-flash", // 429 -> fallback to next model
    "gemini-2.5-flash-lite", // 404 -> fallback to next model
    "gemini-2.0-flash", // success
  ]);
  assert.equal(sleepCalls.length, 1);
  assert.ok(sleepCalls[0] >= 100);
});

test("GeminiClient default models exclude retired 2.0/2.5 and retry/fallback on fetch failed", async () => {
  const calls = [];
  const client = new GeminiClient({
    apiKey: "test-key",
    aiClient: {
      models: {
        async generateContent({ model }) {
          calls.push(model);
          if (calls.length <= 2) {
            throw new TypeError("fetch failed");
          }
          return {
            text: "Berhasil setelah network glitch",
            functionCalls: [],
            candidates: [],
          };
        },
      },
    },
    sleep: async () => {},
  });

  assert.equal(client.models.includes("gemini-2.0-flash"), false);
  assert.equal(client.models.includes("gemini-2.5-flash"), false);
  assert.equal(client.models[0], "gemini-4-hydrogen");

  const res = await client.generateTurn({
    systemInstruction: "You are Niki",
    contents: [{ role: "user", parts: [{ text: "halo" }] }],
  });
  assert.equal(res.text, "Berhasil setelah network glitch");
  assert.deepEqual(calls, [
    "gemini-4-hydrogen",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
  ]);
});

test("GeminiClient summarizeMedia uses inlineData for <= 10MB and Files API for > 10MB", async () => {
  const generateCalls = [];
  const uploadCalls = [];
  const deleteCalls = [];
  const mockAi = {
    models: {
      async generateContent(req) {
        generateCalls.push(req);
        return { text: "Ringkasan oke", functionCalls: [], candidates: [] };
      },
    },
    files: {
      async upload(params) {
        uploadCalls.push(params);
        return {
          uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
          mimeType: params.config.mimeType,
          name: "files/abc123",
        };
      },
      async delete(params) {
        deleteCalls.push(params);
      },
    },
  };

  const client = new GeminiClient({ apiKey: "test-key", aiClient: mockAi });

  // <= 10 MB -> inlineData
  const smallBuf = Buffer.from("small-pdf-content");
  const rSmall = await client.summarizeMedia({
    buffer: smallBuf,
    mimeType: "application/pdf",
    prompt: "Ringkas PDF ini",
  });
  assert.equal(rSmall.text, "Ringkasan oke");
  assert.equal(uploadCalls.length, 0);
  assert.ok(
    generateCalls[0].contents[0].parts.some(
      (p) => p.inlineData && p.inlineData.mimeType === "application/pdf",
    ),
  );

  // > 10 MB -> ai.files.upload + createPartFromUri + delete
  const bigBuf = Buffer.alloc(10 * 1024 * 1024 + 1, 65);
  const rBig = await client.summarizeMedia({
    buffer: bigBuf,
    mimeType: "application/pdf",
    prompt: "Ringkas PDF besar ini",
  });
  assert.equal(rBig.text, "Ringkasan oke");
  assert.equal(uploadCalls.length, 1);
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0].name, "files/abc123");
  assert.ok(
    generateCalls[1].contents[0].parts.some(
      (p) => p.fileData && p.fileData.fileUri.includes("files/abc123"),
    ),
  );
});

test("PendingActionRepository and ChatHistoryRepository execute safe SQL and reject LIMIT ? placeholders", async () => {
  const queries = [];
  const mockDb = {
    async execute(sql, params = []) {
      if (/LIMIT\s+\?/i.test(sql)) {
        throw new Error(
          "MySQL Error 1210: Incorrect arguments to mysqld_stmt_execute (LIMIT ? forbidden)",
        );
      }
      queries.push({ sql, params });
      if (sql.startsWith("INSERT INTO pending_actions")) {
        return [{ insertId: 11 }];
      }
      if (sql.startsWith("SELECT * FROM pending_actions")) {
        return [
          [
            {
              id: 11,
              chat_jid: "owner@s.whatsapp.net",
              action_type: "delete_task",
              payload: JSON.stringify({ taskId: 7 }),
              summary: "Hapus Tugas Algo",
              status: "pending",
              expires_at: new Date(Date.now() + 60000),
            },
          ],
        ];
      }
      if (sql.startsWith("INSERT INTO assistant_messages")) {
        return [{ insertId: 55 }];
      }
      if (sql.startsWith("SELECT * FROM assistant_messages")) {
        // Return DESC order from SQL, repo should reverse to chronological
        return [
          [
            {
              id: 2,
              chat_jid: "owner@s.whatsapp.net",
              role: "model",
              message: "Hai juga!",
            },
            {
              id: 1,
              chat_jid: "owner@s.whatsapp.net",
              role: "user",
              message: "Halo Niki",
            },
          ],
        ];
      }
      return [{ affectedRows: 1 }];
    },
  };

  const pendingRepo = new PendingActionRepository(mockDb);
  const created = await pendingRepo.create({
    chat_jid: "owner@s.whatsapp.net",
    action_type: "delete_task",
    payload: { taskId: 7 },
    summary: "Hapus Tugas Algo",
    expires_at: new Date(Date.now() + 60000),
  });
  assert.equal(created.id, 11);
  const insertPendingQuery = queries.find((q) =>
    q.sql.startsWith("INSERT INTO pending_actions"),
  );
  assert.ok(insertPendingQuery);
  assert.equal(typeof insertPendingQuery.params[2], "string"); // serialized JSON

  const active = await pendingRepo.findActive(
    "owner@s.whatsapp.net",
    new Date(),
  );
  assert.equal(active.id, 11);
  assert.deepEqual(active.payload, { taskId: 7 });

  await pendingRepo.resolve(11, "confirmed");
  assert.ok(
    queries.some((q) =>
      q.sql.includes("UPDATE pending_actions SET status = ? WHERE id = ?"),
    ),
  );

  const historyRepo = new ChatHistoryRepository(mockDb);
  const appended = await historyRepo.append({
    chat_jid: "owner@s.whatsapp.net",
    role: "user",
    message: "Halo Niki",
    wa_message_id: "WA-1",
  });
  assert.equal(appended.id, 55);

  const recent = await historyRepo.listRecent("owner@s.whatsapp.net", 10);
  assert.equal(recent.length, 2);
  assert.equal(recent[0].id, 1); // chronological oldest first
  assert.equal(recent[1].id, 2);
  assert.ok(queries.some((q) => /LIMIT 10\b/.test(q.sql)));
});

test("NikiOrchestrator caps tool-calling rounds to prevent infinite loops", async () => {
  let generateCount = 0;
  const fakeGemini = {
    async generateTurn() {
      generateCount++;
      return {
        functionCalls: [{ name: "get_tasks", args: { days_ahead: 7 } }],
        rawContent: {
          role: "model",
          parts: [
            { functionCall: { name: "get_tasks", args: { days_ahead: 7 } } },
          ],
        },
      };
    },
  };

  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService: {},
    maxToolRounds: 3,
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "cek tugas terus",
  });
  assert.equal(generateCount, 3);
  assert.ok(res.text.length > 0);
});

test("NikiOrchestrator handles .pptx/.docx non-PDF media by saving to vault and refusing AI summary casually", async () => {
  let savedArgs = null;
  const materialVaultService = {
    canAiRead(mime) {
      return mime === "application/pdf" || /^image\//.test(mime);
    },
    async saveMaterial(args) {
      savedArgs = args;
      return {
        id: 99,
        title: "Slide Pertemuan 3",
        original_filename: args.originalFilename,
        mime_type: args.mimeType,
      };
    },
  };

  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn() {
        throw new Error("Should not call Gemini binary read on pptx");
      },
    },
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
      courseRepo: {
        async listCourses() {
          return [];
        },
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService,
    reminderService: {},
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "tolong rangkum ppt ini dong",
    media: {
      buffer: Buffer.from("fake-pptx-bytes"),
      mimeType:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      fileName: "Pertemuan_3.pptx",
    },
  });

  assert.ok(savedArgs !== null);
  assert.equal(savedArgs.originalFilename, "Pertemuan_3.pptx");
  assert.match(res.text, /pdf|gambar/i);
  assert.match(res.text, /simpan|vault|kirim ulang/i);
});

test("NikiOrchestrator handles AI-readable PDF/image media and resend_material attachments", async () => {
  let summarizeCalled = false;
  const matBuf = Buffer.from("%PDF-1.4 test");
  const materialVaultService = {
    canAiRead(mime) {
      return mime === "application/pdf" || /^image\//.test(mime);
    },
    async getMaterialForResend(id) {
      return id === 5
        ? {
            id: 5,
            title: "Modul PBO",
            original_filename: "modul-pbo.pdf",
            mime_type: "application/pdf",
            buffer: matBuf,
          }
        : null;
    },
    async readMaterialBuffer(id) {
      return id === 5 ? matBuf : null;
    },
    materialRepo: {
      async findById(id) {
        return id === 5
          ? { id: 5, mime_type: "application/pdf", title: "Modul PBO" }
          : null;
      },
    },
  };

  let turnCall = 0;
  const fakeGemini = {
    async generateTurn({ contents }) {
      turnCall++;
      if (turnCall === 1) {
        // Verify inline PDF part was included when media is PDF
        const hasInline = JSON.stringify(contents).includes("application/pdf");
        assert.equal(hasInline, true);
        return {
          functionCalls: [
            { name: "resend_material", args: { material_id: 5 } },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "resend_material",
                  args: { material_id: 5 },
                },
              },
            ],
          },
        };
      }
      return { text: "Ini file Modul PBO-nya ya!", functionCalls: [] };
    },
    async summarizeMedia() {
      summarizeCalled = true;
      return { text: "Ringkasan" };
    },
  };

  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService,
    reminderService: {},
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "kirim ulang modul pbo id 5",
    media: {
      buffer: matBuf,
      mimeType: "application/pdf",
      fileName: "soal.pdf",
    },
  });

  assert.equal(summarizeCalled, false);
  assert.equal(res.attachments.length, 1);
  assert.equal(res.attachments[0].fileName, "modul-pbo.pdf");
  assert.equal(res.attachments[0].mimetype, "application/pdf");
  assert.deepEqual(res.attachments[0].buffer, matBuf);
});

test("NikiOrchestrator executes all request_* confirmation-gated tools correctly upon affirmative reply", async () => {
  const declarations = getToolDeclarations();
  const names = declarations.map((d) => d.name);
  for (const reqTool of [
    "request_schedule_override",
    "request_edit_course",
    "request_delete_course",
    "request_edit_task",
    "request_delete_task",
    "request_edit_note",
    "request_delete_note",
    "request_delete_material",
  ]) {
    assert.ok(names.includes(reqTool), `Missing tool declaration: ${reqTool}`);
  }

  const callsLog = [];
  const pendingStore = [];
  let pId = 1;
  const pendingRepo = {
    async create(d) {
      const r = { id: pId++, status: "pending", ...d };
      pendingStore.push(r);
      return r;
    },
    async findActive(chatJid, now) {
      return (
        pendingStore.find(
          (p) =>
            p.chat_jid === chatJid &&
            p.status === "pending" &&
            new Date(p.expires_at) > now,
        ) || null
      );
    },
    async resolve(id, status) {
      const p = pendingStore.find((x) => x.id === id);
      if (p) p.status = status;
    },
  };

  const services = {
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
      async requestScheduleOverride(input) {
        callsLog.push(["requestScheduleOverride", input]);
        return {
          action: "schedule_override",
          payload: {
            course_id: 1,
            override_date: "2026-11-15",
            type: "cancelled",
          },
          course: { name: "PBO" },
          conflicts: [],
        };
      },
      async applyConfirmedOverride(payload) {
        callsLog.push(["applyConfirmedOverride", payload]);
        return { id: 100 };
      },
      async applyConfirmedCourseEdit(payload) {
        callsLog.push(["applyConfirmedCourseEdit", payload]);
        return { id: payload.course_id };
      },
      async applyConfirmedCourseDelete(id) {
        callsLog.push(["applyConfirmedCourseDelete", id]);
        return { success: true };
      },
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
      async applyConfirmedTaskEdit(payload) {
        callsLog.push(["applyConfirmedTaskEdit", payload]);
        return { id: payload.taskId };
      },
      async applyConfirmedTaskDelete(id) {
        callsLog.push(["applyConfirmedTaskDelete", id]);
        return true;
      },
    },
    noteService: {
      async applyConfirmedNoteEdit(payload) {
        callsLog.push(["applyConfirmedNoteEdit", payload]);
        return { id: payload.noteId };
      },
      async applyConfirmedNoteDelete(id) {
        callsLog.push(["applyConfirmedNoteDelete", id]);
        return true;
      },
    },
    materialVaultService: {
      async applyConfirmedMaterialDelete(id) {
        callsLog.push(["applyConfirmedMaterialDelete", id]);
        return true;
      },
    },
    attendanceService: {},
    reminderService: {},
  };

  const scenarios = [
    {
      tool: "request_schedule_override",
      args: {
        course_query: "PBO",
        override_date: "2026-11-15",
        type: "cancelled",
      },
      expectedFn: "applyConfirmedOverride",
    },
    {
      tool: "request_edit_course",
      args: { course_id: 2, name: "AI Lanjut", sks: 4 },
      expectedFn: "applyConfirmedCourseEdit",
    },
    {
      tool: "request_delete_course",
      args: { course_id: 3 },
      expectedFn: "applyConfirmedCourseDelete",
    },
    {
      tool: "request_edit_task",
      args: { task_id: 4, title: "Revisi Makalah" },
      expectedFn: "applyConfirmedTaskEdit",
    },
    {
      tool: "request_delete_task",
      args: { task_id: 5 },
      expectedFn: "applyConfirmedTaskDelete",
    },
    {
      tool: "request_edit_note",
      args: { note_id: 6, content: "Catatan baru" },
      expectedFn: "applyConfirmedNoteEdit",
    },
    {
      tool: "request_delete_note",
      args: { note_id: 7 },
      expectedFn: "applyConfirmedNoteDelete",
    },
    {
      tool: "request_delete_material",
      args: { material_id: 8 },
      expectedFn: "applyConfirmedMaterialDelete",
    },
  ];

  for (const sc of scenarios) {
    let asked = false;
    const fakeGemini = {
      async generateTurn({ contents }) {
        const last = JSON.stringify(contents[contents.length - 1]);
        if (last.includes("pendingConfirmation")) {
          return { text: "Konfirmasi dulu ya?", functionCalls: [] };
        }
        if (!asked) {
          asked = true;
          return {
            functionCalls: [{ name: sc.tool, args: sc.args }],
            rawContent: { role: "model", parts: [] },
          };
        }
        return { text: "Done", functionCalls: [] };
      },
    };

    const orch = new NikiOrchestrator({
      geminiClient: fakeGemini,
      pendingRepo,
      historyRepo: {
        async listRecent() {
          return [];
        },
        async append() {},
      },
      ...services,
    });

    await orch.handleUserTurn({
      chatJid: "owner@s.whatsapp.net",
      text: `jalankan ${sc.tool}`,
    });
    assert.ok(
      !callsLog.some((c) => c[0] === sc.expectedFn),
      `${sc.expectedFn} must not run before confirmation`,
    );

    const confirmRes = await orch.handleUserTurn({
      chatJid: "owner@s.whatsapp.net",
      text: "iya",
    });
    assert.ok(
      callsLog.some((c) => c[0] === sc.expectedFn),
      `${sc.expectedFn} did not run after confirmation`,
    );
    assert.match(confirmRes.text, /berhasil|disimpan|diubah|dihapus/i);
  }

  // Verify exact taskId / noteId / course_id contracts
  const taskEditCall = callsLog.find(
    (c) => c[0] === "applyConfirmedTaskEdit",
  )[1];
  assert.equal(taskEditCall.taskId, 4);
  assert.equal(taskEditCall.updates.title, "Revisi Makalah");

  const taskDeleteCall = callsLog.find(
    (c) => c[0] === "applyConfirmedTaskDelete",
  )[1];
  assert.equal(taskDeleteCall, 5);

  const noteEditCall = callsLog.find(
    (c) => c[0] === "applyConfirmedNoteEdit",
  )[1];
  assert.equal(noteEditCall.noteId, 6);
  assert.equal(noteEditCall.updates.content, "Catatan baru");

  const noteDeleteCall = callsLog.find(
    (c) => c[0] === "applyConfirmedNoteDelete",
  )[1];
  assert.equal(noteDeleteCall, 7);

  const matDeleteCall = callsLog.find(
    (c) => c[0] === "applyConfirmedMaterialDelete",
  )[1];
  assert.equal(matDeleteCall, 8);
});

test("NikiOrchestrator dispatches summarize_material, snooze_reminder, create_task, add_course, log_attendance, and add_note", async () => {
  const dispatched = [];
  const matBuf = Buffer.from("%PDF-1.4 content");
  const pptxBuf = Buffer.from("pptx-binary");

  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn({ contents }) {
        const text = JSON.stringify(contents);
        if (!text.includes("functionResponse")) {
          return {
            functionCalls: [
              {
                name: "summarize_material",
                args: { material_id: 1, question: "inti bab 1?" },
              },
              { name: "summarize_material", args: { material_id: 2 } },
              {
                name: "snooze_reminder",
                args: {
                  reminder_id: 15,
                  task_id: 3,
                  minutes: 45,
                  message_preview: "Tugas AI",
                },
              },
              {
                name: "create_task",
                args: {
                  title: "Makalah AI",
                  deadline_at: "2026-11-20 23:59",
                  steps: [{ title: "BAB 1", assignee: "Putra" }],
                },
              },
              {
                name: "add_course",
                args: {
                  name: "Kecerdasan Buatan",
                  alias: "AI",
                  schedules: [
                    {
                      day_of_week: 1,
                      start_time: "08:00",
                      end_time: "10:30",
                      room: "Lab 2",
                    },
                  ],
                },
              },
              {
                name: "log_attendance",
                args: { course_id: 1, status: "hadir" },
              },
              {
                name: "add_note",
                args: {
                  content: "Dosen minta format IEEE",
                  tags: "ai,makalah",
                },
              },
            ],
          };
        }
        const last = JSON.stringify(contents[contents.length - 1]);
        assert.match(last, /Ringkasan Bab 1/);
        assert.match(last, /"supported":false/);
        return { text: "Semua beres dijalankan!", functionCalls: [] };
      },
      async summarizeMedia(args) {
        dispatched.push(["summarizeMedia", args.mimeType, args.prompt]);
        return { text: "Ringkasan Bab 1" };
      },
    },
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
      async addCourseWithSchedules(input) {
        dispatched.push(["addCourseWithSchedules", input]);
        return { id: 1, ...input };
      },
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
      async createTask(input) {
        dispatched.push(["createTask", input]);
        return { id: 3, ...input };
      },
      async addTaskSteps(taskId, steps) {
        dispatched.push(["addTaskSteps", taskId, steps]);
        return steps;
      },
    },
    noteService: {
      async addNote(input) {
        dispatched.push(["addNote", input]);
        return { id: 9, ...input };
      },
    },
    attendanceService: {
      async logAttendance(input) {
        dispatched.push(["logAttendance", input]);
        return { id: 4, ...input };
      },
    },
    materialVaultService: {
      canAiRead(mime) {
        return mime === "application/pdf" || /^image\//.test(mime);
      },
      materialRepo: {
        async findById(id) {
          if (id === 1)
            return { id: 1, title: "Bab 1", mime_type: "application/pdf" };
          if (id === 2)
            return {
              id: 2,
              title: "Slide 2",
              mime_type:
                "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            };
          return null;
        },
      },
      async readMaterialBuffer(id) {
        if (id === 1) return matBuf;
        if (id === 2) return pptxBuf;
        return null;
      },
    },
    reminderService: {
      async createSnooze(input) {
        dispatched.push(["createSnooze", input]);
        return { id: 88, ...input };
      },
    },
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "tes semua tool",
  });
  assert.equal(res.text, "Semua beres dijalankan!");
  assert.ok(
    dispatched.some(
      (d) => d[0] === "summarizeMedia" && d[1] === "application/pdf",
    ),
  );
  assert.ok(
    dispatched.some(
      (d) =>
        d[0] === "createSnooze" && d[1].reminderId === 15 && d[1].taskId === 3,
    ),
  );
  assert.ok(
    dispatched.some(
      (d) => d[0] === "createTask" && d[1].title === "Makalah AI",
    ),
  );
  assert.ok(dispatched.some((d) => d[0] === "addTaskSteps" && d[1] === 3));
  assert.ok(
    dispatched.some(
      (d) => d[0] === "addCourseWithSchedules" && d[1].alias === "AI",
    ),
  );
  assert.ok(
    dispatched.some((d) => d[0] === "logAttendance" && d[1].status === "hadir"),
  );
  assert.ok(
    dispatched.some((d) => d[0] === "addNote" && d[1].tags === "ai,makalah"),
  );
});

test("NikiOrchestrator supersedes prior pending action on multi-request_* and never runs cancelled one on later oke", async () => {
  const pendingStore = [];
  let pId = 1;
  const deletedTasks = [];
  const pendingRepo = {
    async create(d) {
      const r = { id: pId++, status: "pending", ...d };
      pendingStore.push(r);
      return r;
    },
    async findActive(chatJid, now) {
      return (
        pendingStore.find(
          (p) =>
            p.chat_jid === chatJid &&
            p.status === "pending" &&
            new Date(p.expires_at) > now,
        ) || null
      );
    },
    async resolve(id, status) {
      const p = pendingStore.find((x) => x.id === id);
      if (p) p.status = status;
    },
  };

  let round = 0;
  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn({ contents }) {
        round++;
        if (round === 1) {
          return {
            functionCalls: [
              {
                name: "request_delete_task",
                args: { task_id: 11, reason: "pertama" },
              },
              {
                name: "request_delete_task",
                args: { task_id: 22, reason: "kedua" },
              },
            ],
            rawContent: { role: "model", parts: [] },
          };
        }
        return { text: "Konfirmasi hapus tugas 22?", functionCalls: [] };
      },
    },
    pendingRepo,
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
      async applyConfirmedTaskDelete(id) {
        deletedTasks.push(id);
        return true;
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService: {},
  });

  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "hapus tugas 11 dan 22",
  });
  assert.equal(pendingStore[0].status, "cancelled");
  assert.equal(pendingStore[1].status, "pending");

  await orch.handleUserTurn({ chatJid: "owner@s.whatsapp.net", text: "oke" });
  assert.deepEqual(deletedTasks, [22]);
  assert.equal(pendingStore[1].status, "confirmed");
});

test("NikiOrchestrator resolves pending action even when confirmed executor throws", async () => {
  const pendingStore = [
    {
      id: 50,
      chat_jid: "owner@s.whatsapp.net",
      action_type: "delete_task",
      payload: { taskId: 999 },
      summary: "Hapus tugas 999",
      status: "pending",
      expires_at: new Date(Date.now() + 60000),
    },
  ];
  const pendingRepo = {
    async findActive(chatJid, now) {
      return (
        pendingStore.find(
          (p) =>
            p.chat_jid === chatJid &&
            p.status === "pending" &&
            new Date(p.expires_at) > now,
        ) || null
      );
    },
    async resolve(id, status) {
      const p = pendingStore.find((x) => x.id === id);
      if (p) p.status = status;
    },
  };

  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn() {
        return { text: "Ok", functionCalls: [] };
      },
    },
    pendingRepo,
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
      async applyConfirmedTaskDelete() {
        throw new Error("DB connection lost");
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService: {},
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "iya",
  });
  assert.equal(pendingStore[0].status, "cancelled");
  assert.match(res.text, /gagal|dibatalkan/i);

  // Subsequent unrelated 'oke' must NOT re-trigger the failed pending action
  const res2 = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "oke",
  });
  assert.equal(res2.text, "Ok");
});

test("NikiOrchestrator normalizes null/array/primitive tool outputs into JSON objects and forwards fc.id", async () => {
  let capturedFunctionResponseParts = null;
  let turn = 0;

  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn({ contents }) {
        turn++;
        if (turn === 1) {
          return {
            functionCalls: [
              { id: "call_arr", name: "get_tasks", args: {} },
              { id: "call_null", name: "complete_task_or_reminder", args: {} },
            ],
            rawContent: { role: "model", parts: [] },
          };
        }
        capturedFunctionResponseParts = contents[contents.length - 1].parts;
        return { text: "Beres!", functionCalls: [] };
      },
    },
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return null;
      }, // test null handling inside get_tasks or direct array via override
      async applyConfirmedTaskDelete() {
        return null;
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService: {},
  });

  // Stub _executeToolCall for exact array and null return verification
  const origExec = orch._executeToolCall.bind(orch);
  orch._executeToolCall = async (fc, ctx) => {
    if (fc.name === "get_tasks") return [{ id: 1, title: "T1" }];
    if (fc.name === "complete_task_or_reminder") return null;
    return origExec(fc, ctx);
  };

  await orch.handleUserTurn({ chatJid: "owner@s.whatsapp.net", text: "cek" });
  assert.equal(capturedFunctionResponseParts.length, 2);
  assert.equal(
    capturedFunctionResponseParts[0].functionResponse.id,
    "call_arr",
  );
  assert.deepEqual(capturedFunctionResponseParts[0].functionResponse.response, {
    result: [{ id: 1, title: "T1" }],
  });
  assert.equal(
    capturedFunctionResponseParts[1].functionResponse.id,
    "call_null",
  );
  assert.deepEqual(capturedFunctionResponseParts[1].functionResponse.response, {
    result: null,
    ok: false,
  });
});

test("PendingActionRepository cancels prior pending rows on create and handles pre-parsed JSON + expiry", async () => {
  const sqlLog = [];
  const mockDb = {
    async execute(sql, params) {
      sqlLog.push({ sql, params });
      if (sql.includes("INSERT INTO pending_actions")) {
        return [{ insertId: 77 }];
      }
      if (sql.includes("SELECT * FROM pending_actions")) {
        return [
          [
            {
              id: 77,
              chat_jid: "owner@s.whatsapp.net",
              action_type: "edit_note",
              payload: { noteId: 3, updates: { content: "abc" } }, // pre-parsed object from mysql2
              summary: "Edit note 3",
              status: "pending",
              expires_at: new Date(Date.now() + 60000),
            },
          ],
        ];
      }
      return [{ affectedRows: 1 }];
    },
  };

  const repo = new PendingActionRepository(mockDb);
  await repo.create({
    chat_jid: "owner@s.whatsapp.net",
    action_type: "edit_note",
    payload: { noteId: 3, updates: { content: "abc" } },
    summary: "Edit note 3",
  });

  assert.ok(
    sqlLog[0].sql.includes("UPDATE pending_actions SET status = 'cancelled'"),
  );
  assert.ok(sqlLog[1].sql.includes("INSERT INTO pending_actions"));

  const active = await repo.findActive("owner@s.whatsapp.net", new Date());
  assert.ok(
    sqlLog.some((s) =>
      s.sql.includes("UPDATE pending_actions SET status = 'expired'"),
    ),
  );
  assert.deepEqual(active.payload, { noteId: 3, updates: { content: "abc" } });
});

test("NikiOrchestrator guards trailing negation after affirmative prefix and short course alias word boundaries", async () => {
  let deleted = false;
  const pendingStore = [
    {
      id: 12,
      chat_jid: "owner@s.whatsapp.net",
      action_type: "delete_task",
      payload: { taskId: 5 },
      summary: "Hapus tugas 5",
      status: "pending",
      expires_at: new Date(Date.now() + 60000),
    },
  ];
  const pendingRepo = {
    async findActive(chatJid, now) {
      return (
        pendingStore.find(
          (p) =>
            p.chat_jid === chatJid &&
            p.status === "pending" &&
            new Date(p.expires_at) > now,
        ) || null
      );
    },
    async resolve(id, status) {
      const p = pendingStore.find((x) => x.id === id);
      if (p) p.status = status;
    },
  };

  let savedMediaCourseId = "unset";
  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn() {
        return { text: "Oke dibatalin ya!", functionCalls: [] };
      },
    },
    pendingRepo,
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
      async applyConfirmedTaskDelete() {
        deleted = true;
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
      courseRepo: {
        async listCourses() {
          return [{ id: 1, name: "Kecerdasan Buatan", alias: "AI" }];
        },
      },
    },
    materialVaultService: {
      canAiRead(mime) {
        return mime === "application/pdf" || /^image\//.test(mime);
      },
      async saveMaterial(args) {
        savedMediaCourseId = args.courseId;
        return { id: 1 };
      },
    },
    noteService: {},
    attendanceService: {},
    reminderService: {},
  });

  // "ya gak jadi" must cancel, NOT delete
  const rNeg = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "ya gak jadi",
  });
  assert.equal(deleted, false);
  assert.equal(pendingStore[0].status, "cancelled");
  assert.match(rNeg.text, /dibatalin/i);

  // "selesai" contains "ai" substring, must NOT match alias "AI"
  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "materi baru selesai dibuat",
    media: {
      buffer: Buffer.from("pptx"),
      mimeType:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      fileName: "slide.pptx",
    },
  });
  assert.equal(savedMediaCourseId, null);
});

test("GeminiClient.prepareMediaPart polls PROCESSING uploaded files until ACTIVE and throws on FAILED", async () => {
  let getCalls = 0;
  const client = new GeminiClient({
    apiKey: "test-key",
    sleep: async () => {},
    aiClient: {
      models: {
        async generateContent() {
          return { text: "ok" };
        },
      },
      files: {
        async upload() {
          return {
            name: "files/big1",
            uri: "https://files/big1",
            mimeType: "application/pdf",
            state: "PROCESSING",
          };
        },
        async get() {
          getCalls++;
          if (getCalls === 1) {
            return {
              name: "files/big1",
              uri: "https://files/big1",
              mimeType: "application/pdf",
              state: "PROCESSING",
            };
          }
          return {
            name: "files/big1",
            uri: "https://files/big1",
            mimeType: "application/pdf",
            state: "ACTIVE",
          };
        },
        async delete() {},
      },
    },
  });

  const bigBuf = Buffer.alloc(10 * 1024 * 1024 + 1, 65);
  const prepared = await client.prepareMediaPart(
    bigBuf,
    "application/pdf",
    "big.pdf",
  );
  assert.equal(getCalls, 2);
  assert.equal(prepared.part.fileData.fileUri, "https://files/big1");

  const failedClient = new GeminiClient({
    apiKey: "test-key",
    sleep: async () => {},
    aiClient: {
      files: {
        async upload() {
          return { name: "files/bad", state: "PROCESSING" };
        },
        async get() {
          return { name: "files/bad", state: "FAILED" };
        },
      },
    },
  });
  await assert.rejects(
    () => failedClient.prepareMediaPart(bigBuf, "application/pdf", "bad.pdf"),
    /processing failed/i,
  );
});

test("NikiOrchestrator forwards quotedText + isForwarded context and reuses recent uploaded media on follow-up", async () => {
  const seenContents = [];
  const fakeGemini = {
    async generateTurn({ contents }) {
      seenContents.push(contents);
      return {
        text: "Penjelasan Niki nih",
        functionCalls: [],
        rawContent: { role: "model", parts: [{ text: "Penjelasan Niki nih" }] },
      };
    },
  };

  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: { canAiRead: () => true },
    reminderService: {},
  });

  // Turn 1: send PDF
  const pdfBuf = Buffer.from("%PDF-1.4 sample");
  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "",
    media: {
      buffer: pdfBuf,
      mimeType: "application/pdf",
      fileName: "Edaran_FSL.pdf",
    },
  });

  // Turn 2: immediate follow-up question without re-attaching file
  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "Nik maksud chat dri dosen gw ini apaan?",
  });

  assert.equal(seenContents.length, 2);
  const turn2LastUserParts = seenContents[1][seenContents[1].length - 1].parts;
  assert.ok(
    turn2LastUserParts.some(
      (p) => p.inlineData && p.inlineData.mimeType === "application/pdf",
    ),
  );
  const turn2Text = turn2LastUserParts.find(
    (p) => typeof p.text === "string",
  ).text;
  assert.match(turn2Text, /Edaran_FSL\.pdf/);

  // Turn 3: quoted statement from someone + forwarded flag
  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "ini tuh maksudnya gimana ya?",
    quotedText: "Besok pengumpulan proposal diundur ke Senin jam 12.",
    isForwarded: true,
  });
  const turn3Text = seenContents[2][seenContents[2].length - 1].parts.find(
    (p) => typeof p.text === "string",
  ).text;
  assert.match(
    turn3Text,
    /Pesan yang di-reply user.*Besok pengumpulan proposal/,
  );
  assert.match(turn3Text, /terusan \(forward\)/);
});

test("NikiOrchestrator executes fetch_webpage_info tool via webReader and avoids jadwal assumptions in prompt", async () => {
  let fetchedUrl = null;
  let capturedSystemPrompt = "";
  let turn = 0;

  const fakeGemini = {
    async generateTurn({ systemInstruction, contents }) {
      capturedSystemPrompt = systemInstruction;
      turn++;
      if (turn === 1) {
        return {
          functionCalls: [
            {
              name: "fetch_webpage_info",
              args: {
                url: "https://masdar.my.site.com/y4sFslPortal/event-registration",
              },
            },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "fetch_webpage_info",
                  args: {
                    url: "https://masdar.my.site.com/y4sFslPortal/event-registration",
                  },
                },
              },
            ],
          },
        };
      }
      const toolResp = JSON.stringify(contents[contents.length - 1]);
      assert.match(toolResp, /Future Sustainability Leaders Portal/);
      return {
        text: "Itu portal daftar Future Sustainability Leaders ya.",
        functionCalls: [],
        rawContent: {
          role: "model",
          parts: [
            { text: "Itu portal daftar Future Sustainability Leaders ya." },
          ],
        },
      };
    },
  };

  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo: {
      async findActive() {
        return null;
      },
    },
    historyRepo: {
      async listRecent() {
        return [];
      },
      async append() {},
    },
    taskService: {
      async getUpcomingTasks() {
        return [];
      },
    },
    courseService: {
      async getEffectiveScheduleForDate() {
        return [];
      },
    },
    noteService: {},
    attendanceService: {},
    materialVaultService: { canAiRead: () => true },
    reminderService: {},
    webReader: async (url) => {
      fetchedUrl = url;
      return {
        ok: true,
        url,
        title: "Future Sustainability Leaders Portal",
        description: "Apply online",
        excerpt: "Open for students.",
      };
    },
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "coba pelajari link ini https://masdar.my.site.com/y4sFslPortal/event-registration",
  });

  assert.equal(
    fetchedUrl,
    "https://masdar.my.site.com/y4sFslPortal/event-registration",
  );
  assert.match(res.text, /Future Sustainability Leaders/);
  assert.match(capturedSystemPrompt, /JANGAN berasumsi.*jadwal matkul/i);
  assert.match(
    capturedSystemPrompt,
    /DILARANG menunda jawaban.*Tunggu sebentar/i,
  );
});

test("NikiOrchestrator anchors current WIB daypart (siang at 12:00) and runs create_reminder + list_reminders + request_cancel_reminder", async () => {
  const realTime = require("../../src/assistant/utils/time");
  const fixedTimeUtil = {
    ...realTime,
    getNowWib: () => new Date("2026-11-16T12:00:00+07:00"),
  };

  let capturedSystemPrompt = "";
  let capturedTurnContents = null;
  let pendingRow = null;
  const remindersStore = [];
  let round = 0;

  const fakeGemini = {
    async generateTurn({ systemInstruction, contents }) {
      capturedSystemPrompt = systemInstruction;
      capturedTurnContents = contents;
      round++;
      if (round === 1) {
        return {
          functionCalls: [
            {
              name: "create_reminder",
              args: {
                title: "Pergi ke coffee shop (ada kerjaan)",
                event_at: "2026-11-16 15:00",
              },
            },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "create_reminder",
                  args: {
                    title: "Pergi ke coffee shop (ada kerjaan)",
                    event_at: "2026-11-16 15:00",
                  },
                },
              },
            ],
          },
        };
      }
      if (round === 2) {
        return {
          text: "Oke, udah aku simpen ya buat pergi ke coffee shop jam 15.00. Nanti jam 14.00 WIB aku ingetin.",
          functionCalls: [],
        };
      }
      if (round === 3) {
        return {
          functionCalls: [{ name: "list_reminders", args: {} }],
          rawContent: {
            role: "model",
            parts: [{ functionCall: { name: "list_reminders", args: {} } }],
          },
        };
      }
      if (round === 4) {
        const last = JSON.stringify(contents[contents.length - 1]);
        assert.match(last, /Pergi ke coffee shop/);
        return { text: "Ada 1 jadwal keluar jam 15.00.", functionCalls: [] };
      }
      if (round === 5) {
        return {
          functionCalls: [
            {
              name: "request_cancel_reminder",
              args: { reminder_id: 77, reason: "Gak jadi keluar" },
            },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "request_cancel_reminder",
                  args: { reminder_id: 77, reason: "Gak jadi keluar" },
                },
              },
            ],
          },
        };
      }
      return { text: "Beneran mau batalin pengingatnya?", functionCalls: [] };
    },
  };

  let cancelledId = null;
  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    timeUtil: fixedTimeUtil,
    pendingRepo: {
      async findActive() {
        return pendingRow;
      },
      async create(data) {
        pendingRow = { id: 88, ...data };
        return pendingRow;
      },
      async resolve(id, status) {
        if (pendingRow && pendingRow.id === id) pendingRow = null;
        return status;
      },
    },
    historyRepo: {
      async listRecent() {
        return [
          {
            role: "user",
            message: "malam nik",
            created_at: new Date("2026-11-15T22:15:00+07:00"),
          },
        ];
      },
      async append() {},
    },
    taskService: { async getUpcomingTasks() { return []; } },
    courseService: { async getEffectiveScheduleForDate() { return []; } },
    noteService: {},
    attendanceService: {},
    materialVaultService: {},
    reminderService: {
      async createPersonalReminder(input) {
        const created = {
          id: 77,
          title: input.title,
          event_at: "2026-11-16 15:00 WIB",
          remind_at_wib: "2026-11-16 14:00 WIB",
        };
        remindersStore.push(created);
        return created;
      },
      async listUpcomingPending() {
        return remindersStore;
      },
      async cancelReminder(id) {
        cancelledId = id;
        return true;
      },
    },
  });

  const r1 = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "ingetin gua jam 15.00 mau pergi ke coffee shop ada kerjaan",
  });
  assert.match(r1.text, /14\.00 WIB/);
  assert.match(capturedSystemPrompt, /pukul 12:00 WIB \(siang\)/);
  assert.match(capturedSystemPrompt, /DILARANG menyuruh tidur.*malam ini/i);
  assert.match(capturedTurnContents[0].parts[0].text, /^\[22:15 WIB\] malam nik$/);
  const userTurnText = capturedTurnContents[1].parts.find((p) => p.text).text;
  assert.match(userTurnText, /Waktu sekarang:.*12:00 WIB \(siang\)/);

  const r2 = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "ada jadwal keluar gak hari ini?",
  });
  assert.match(r2.text, /15\.00/);
  assert.match(capturedSystemPrompt, /Pergi ke coffee shop/);

  await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "batalin aja pengingat coffee shop",
  });
  const confirm = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "iya",
  });
  assert.equal(cancelledId, 77);
  assert.match(confirm.text, /batalin/i);
});

test("NikiOrchestrator processes audio voice notes directly and dispatches remember_fact, log_expense, get_expense_summary, and web_search", async () => {
  const seenTurns = [];
  let pendingRow = null;
  let turn = 0;

  const fakeGemini = {
    async generateTurn({ systemInstruction, contents }) {
      seenTurns.push({ systemInstruction, contents });
      turn++;
      if (turn === 1) {
        return {
          functionCalls: [
            {
              name: "remember_fact",
              args: {
                key: "kopi_favorit",
                category: "preferensi",
                value: "Americano less sugar",
              },
            },
            {
              name: "log_expense",
              args: {
                amount: 28000,
                category: "makan_minum",
                description: "Kopi sore",
              },
            },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "remember_fact",
                  args: {
                    key: "kopi_favorit",
                    category: "preferensi",
                    value: "Americano less sugar",
                  },
                },
              },
              {
                functionCall: {
                  name: "log_expense",
                  args: {
                    amount: 28000,
                    category: "makan_minum",
                    description: "Kopi sore",
                  },
                },
              },
            ],
          },
        };
      }
      if (turn === 2) {
        return {
          text: "Oke VN kamu udah aku dengerin, kopi favorit sama jajan Rp 28.000 udah dicatet ya.",
          functionCalls: [],
        };
      }
      if (turn === 3) {
        return {
          functionCalls: [
            { name: "get_expense_summary", args: { period: "today" } },
            { name: "web_search", args: { query: "cuaca karawang hari ini" } },
          ],
          rawContent: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "get_expense_summary",
                  args: { period: "today" },
                },
              },
              {
                functionCall: {
                  name: "web_search",
                  args: { query: "cuaca karawang hari ini" },
                },
              },
            ],
          },
        };
      }
      const last = JSON.stringify(contents[contents.length - 1]);
      assert.match(last, /28\.000/);
      assert.match(last, /Cerah berawan/);
      return {
        text: "Total jajan Rp 28.000, cuaca Karawang cerah berawan.",
        functionCalls: [],
      };
    },
  };

  let loggedExpense = null;
  let rememberedFact = null;
  let searchedQuery = null;

  const orch = new NikiOrchestrator({
    geminiClient: fakeGemini,
    pendingRepo: {
      async findActive() {
        return pendingRow;
      },
      async create(d) {
        pendingRow = { id: 1, ...d };
        return pendingRow;
      },
      async resolve() {
        pendingRow = null;
      },
    },
    historyRepo: { async listRecent() { return []; }, async append() {} },
    taskService: { async getUpcomingTasks() { return []; } },
    courseService: { async getEffectiveScheduleForDate() { return []; } },
    noteService: {},
    attendanceService: {},
    materialVaultService: { canAiRead: () => false },
    reminderService: {},
    memoryService: {
      async getPromptSummary() {
        return [{ key: "panggilan", category: "umum", value: "Putra" }];
      },
      async rememberFact(arg) {
        rememberedFact = arg;
        return arg;
      },
    },
    expenseService: {
      async logExpense(arg) {
        loggedExpense = arg;
        return { ...arg, amount_formatted: "Rp 28.000" };
      },
      async getSummary() {
        return { period: "today", total_formatted: "Rp 28.000", count: 1 };
      },
    },
    webSearcher: async (q) => {
      searchedQuery = q;
      return { ok: true, summary: "Cerah berawan 32C", sources: [] };
    },
  });

  // 1. Voice note turn (empty text, audio/ogg buffer)
  const vnRes = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "",
    media: {
      buffer: Buffer.from("OggS-fake-voice-note"),
      mimeType: "audio/ogg; codecs=opus",
      fileName: "voice-note-1.ogg",
    },
  });

  assert.match(vnRes.text, /VN kamu udah aku dengerin/);
  assert.equal(rememberedFact.key, "kopi_favorit");
  assert.equal(loggedExpense.amount, 28000);
  assert.equal(loggedExpense.source, "chat");
  assert.match(seenTurns[0].systemInstruction, /Americano|Putra/);

  const vnParts = seenTurns[0].contents[0].parts;
  assert.ok(
    vnParts.some(
      (p) => p.inlineData && p.inlineData.mimeType === "audio/ogg",
    ),
  );

  // 2. Subsequent text turn: runs summary + web_search and MUST NOT replay the voice note audio
  const qRes = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "rekap jajan hari ini sama cek cuaca karawang dong",
  });
  assert.equal(searchedQuery, "cuaca karawang hari ini");
  assert.match(qRes.text, /28\.000/);
  const followUpParts = seenTurns[2].contents[seenTurns[2].contents.length - 1].parts;
  assert.equal(followUpParts.some((p) => p.inlineData), false);
});

test("buildWeekCalendarWib resolves current week, Sunday, next week, and month rollover accurately in WIB", () => {
  const realTime = require("../../src/assistant/utils/time");

  const tuesdayCal = realTime.buildWeekCalendarWib(new Date("2026-11-17T00:35:00+07:00"));
  assert.equal(tuesdayCal.mondayYmd, "2026-11-16");
  assert.match(tuesdayCal.thisWeekLine, /Senin 16 Nov \(2026-11-16, kemarin\)/);
  assert.match(tuesdayCal.thisWeekLine, /Selasa 17 Nov \(2026-11-17, hari ini\)/);
  assert.match(tuesdayCal.thisWeekLine, /Rabu 18 Nov \(2026-11-18, besok\)/);
  assert.match(tuesdayCal.thisWeekLine, /Kamis 19 Nov \(2026-11-19, lusa\)/);
  assert.match(tuesdayCal.thisWeekLine, /Minggu 22 Nov \(2026-11-22\)/);
  assert.match(tuesdayCal.nextWeekLine, /Senin 23 Nov \(2026-11-23\)/);
  assert.match(tuesdayCal.nextWeekLine, /Minggu 29 Nov \(2026-11-29\)/);

  // Sunday stays in current week as hari ini; next week starts Monday
  const sundayCal = realTime.buildWeekCalendarWib(new Date("2026-11-22T15:00:00+07:00"));
  assert.equal(sundayCal.mondayYmd, "2026-11-16");
  assert.match(sundayCal.thisWeekLine, /Senin 16 Nov \(2026-11-16, sudah lewat\)/);
  assert.match(sundayCal.thisWeekLine, /Minggu 22 Nov \(2026-11-22, hari ini\)/);
  assert.match(sundayCal.nextWeekLine, /Senin 23 Nov \(2026-11-23, besok\)/);

  // Month boundary crossing Nov -> Dec
  const rolloverCal = realTime.buildWeekCalendarWib(new Date("2026-11-30T10:00:00+07:00"));
  assert.match(rolloverCal.thisWeekLine, /Senin 30 Nov \(2026-11-30, hari ini\)/);
  assert.match(rolloverCal.thisWeekLine, /Selasa 1 Des \(2026-12-01, besok\)/);
  assert.match(rolloverCal.thisWeekLine, /Minggu 6 Des \(2026-12-06\)/);
});

test("NikiOrchestrator injects current and next week WIB calendar into systemInstruction", async () => {
  const realTime = require("../../src/assistant/utils/time");
  const fixedTimeUtil = {
    ...realTime,
    getNowWib: () => new Date("2026-11-17T00:35:00+07:00"),
  };

  let capturedSystem = "";
  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn({ systemInstruction }) {
        capturedSystem = systemInstruction;
        return { text: "Hari Minggu minggu ini tanggal 22 November 2026 yaa.", functionCalls: [] };
      },
    },
    timeUtil: fixedTimeUtil,
    pendingRepo: { async findActive() { return null; } },
    chatHistoryRepo: { async listRecent() { return []; }, async append() {} },
    courseService: { async getEffectiveScheduleForDate() { return []; } },
    taskService: { async getUpcomingTasks() { return []; } },
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "hari minggu minggu ini tanggal berapa?",
  });

  assert.match(capturedSystem, /Kalender minggu ini \(Senin-Minggu WIB\):.*Minggu 22 Nov \(2026-11-22\)/);
  assert.match(capturedSystem, /Kalender minggu depan \(Senin-Minggu WIB\):.*Minggu 29 Nov \(2026-11-29\)/);
  assert.match(capturedSystem, /JANGAN menyuruh user cek kalender sendiri/);
  assert.match(res.text, /22 November 2026/);
});

test("NikiOrchestrator dispatches get_weather to WeatherService.getForecast", async () => {
  let round = 0;
  let weatherCalled = false;
  const orch = new NikiOrchestrator({
    geminiClient: {
      async generateTurn({ contents }) {
        round++;
        if (round === 1) {
          return {
            functionCalls: [{ name: "get_weather", args: {} }],
            rawContent: {
              role: "model",
              parts: [{ functionCall: { name: "get_weather", args: {} } }],
            },
          };
        }
        const last = JSON.stringify(contents[contents.length - 1]);
        assert.match(last, /Karawang/);
        assert.match(last, /32/);
        return { text: "Siang ini di Karawang 32 derajat, cerah yaa.", functionCalls: [] };
      },
    },
    pendingRepo: { async findActive() { return null; } },
    chatHistoryRepo: { async listRecent() { return []; }, async append() {} },
    courseService: { async getEffectiveScheduleForDate() { return []; } },
    taskService: { async getUpcomingTasks() { return []; } },
    weatherService: {
      async getForecast() {
        weatherCalled = true;
        return { ok: true, city: "Karawang", currentTempC: 32, currentCondition: "cerah", maxUvRemaining: 8.5, willRainToday: false };
      },
    },
  });

  const res = await orch.handleUserTurn({
    chatJid: "owner@s.whatsapp.net",
    text: "cuaca karawang sekarang gimana nik?",
  });
  assert.equal(weatherCalled, true);
  assert.match(res.text, /32 derajat/);
});

test("GeminiClient cools down 503/timed-out models, fails over via requestTimeoutMs, and sets thinkingLevel low", async () => {
  const seenModels = [];
  const seenConfigs = [];
  const client = new GeminiClient({
    apiKey: "test-key",
    models: ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
    requestTimeoutMs: 50,
    cooldownMs: 60000,
    sleep: async () => {},
    aiClient: {
      models: {
        async generateContent({ model, config }) {
          seenModels.push(model);
          seenConfigs.push(config);
          if (model === "gemini-4-hydrogen") {
            const err = new Error("503 UNAVAILABLE");
            err.status = 503;
            throw err;
          }
          if (model === "gemini-3.8-flash") {
            await new Promise((resolve) => setTimeout(resolve, 200));
            return { text: "too late", functionCalls: [], candidates: [] };
          }
          return { text: "Cepat banget!", functionCalls: [], candidates: [] };
        },
      },
    },
  });

  // Turn 1: 4-hydrogen retries once on 503 then cools down; 3.8-flash times out at 50ms then cools down; lands on 3.5-flash-lite
  const res1 = await client.generateTurn({
    contents: [{ role: "user", parts: [{ text: "halo" }] }],
  });
  assert.equal(res1.text, "Cepat banget!");
  assert.deepEqual(seenModels, [
    "gemini-4-hydrogen",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
  ]);
  assert.equal(seenConfigs[0].thinkingConfig.thinkingLevel, "low");

  // Turn 2 within cooldown skips both cooled models directly to 3.5-flash-lite
  const res2 = await client.generateTurn({
    contents: [{ role: "user", parts: [{ text: "cek lagi" }] }],
  });
  assert.equal(res2.text, "Cepat banget!");
  assert.deepEqual(seenModels, [
    "gemini-4-hydrogen",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite",
  ]);
});


