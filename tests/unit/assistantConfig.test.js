// tests/unit/assistantConfig.test.js
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildPoolConfig } = require("../../src/config/db");
const pool = require("../../src/config/db");
const time = require("../../src/assistant/utils/time");

after(async () => {
  // Wait a brief tick to let initial test connection settle before closing pool
  await new Promise((r) => setTimeout(r, 50));
  await pool.end();
});

test("buildPoolConfig supports DB_PORT and DB_SSL", () => {
  const localCfg = buildPoolConfig({
    DB_HOST: "localhost",
    DB_USER: "root",
    DB_PASS: "",
    DB_NAME: "wa_bot_db",
  });
  assert.equal(localCfg.port, 3306);
  assert.equal(localCfg.ssl, undefined);

  const cloudCfg = buildPoolConfig({
    DB_HOST: "gateway.tidbcloud.com",
    DB_PORT: "4000",
    DB_USER: "u",
    DB_PASS: "p",
    DB_NAME: "db",
    DB_SSL: "true",
  });
  assert.equal(cloudCfg.port, 4000);
  assert.deepEqual(cloudCfg.ssl, {
    minVersion: "TLSv1.2",
    rejectUnauthorized: true,
  });
});

test("time utils format Asia/Jakarta date, time, and weekday consistently", () => {
  const utcDate = new Date("2026-11-14T18:30:00.000Z"); // 2026-11-15 01:30 WIB (Minggu = 7 / 0)
  assert.equal(time.formatDateWib(utcDate), "2026-11-15");
  assert.equal(time.formatTimeWib(utcDate), "01:30");
  assert.equal(time.getDayOfWeekWib(utcDate), 7); // 1=Senin .. 7=Minggu
  assert.equal(time.DEFAULT_TIMEZONE, "Asia/Jakarta");

  const parsed = time.parseDateTimeWib("2026-11-15 01:30");
  assert.equal(parsed.toISOString(), "2026-11-14T18:30:00.000Z");

  const added = time.addMinutes(parsed, 45);
  assert.equal(time.formatTimeWib(added), "02:15");

  const now = time.getNowWib();
  assert.ok(now instanceof Date);
  assert.ok(!isNaN(now.getTime()));
});

test("init_assistant.sql defines all 11 required tables", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "../../init_assistant.sql"),
    "utf8",
  );
  const required = [
    "courses",
    "course_schedules",
    "schedule_overrides",
    "attendance_logs",
    "tasks",
    "task_steps",
    "reminders",
    "notes",
    "course_materials",
    "pending_actions",
    "assistant_messages",
    "user_memories",
    "expenses",
  ];
  for (const table of required) {
    assert.match(
      sql,
      new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`, "i"),
    );
  }
});

test("getDaypartWib labels pagi, siang, sore, and malam accurately in WIB", () => {
  assert.equal(
    time.getDaypartWib(new Date("2026-11-16T07:30:00+07:00")),
    "pagi",
  );
  assert.equal(
    time.getDaypartWib(new Date("2026-11-16T12:00:00+07:00")),
    "siang",
  );
  assert.equal(
    time.getDaypartWib(new Date("2026-11-16T15:30:00+07:00")),
    "sore",
  );
  assert.equal(
    time.getDaypartWib(new Date("2026-11-16T21:00:00+07:00")),
    "malam",
  );
  assert.equal(
    time.getDaypartWib(new Date("2026-11-16T00:15:00+07:00")),
    "malam",
  );
  assert.equal(
    time.formatTimeWib(new Date("2026-11-16T00:15:00+07:00")),
    "00:15",
  );
});
