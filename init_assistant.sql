-- ===================================================
-- Niki Personal Assistant Database Schema
-- Tables: 11
-- ===================================================

-- 1. Courses
CREATE TABLE IF NOT EXISTS courses (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    alias VARCHAR(100) NULL,
    sks TINYINT NOT NULL DEFAULT 3,
    lecturer VARCHAR(255) NULL,
    active TINYINT NOT NULL DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_courses_active (active),
    INDEX idx_courses_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Course Schedules (1:N multi-slot)
CREATE TABLE IF NOT EXISTS course_schedules (
    id INT AUTO_INCREMENT PRIMARY KEY,
    course_id INT NOT NULL,
    day_of_week TINYINT NOT NULL COMMENT '1=Senin .. 7=Minggu',
    start_time CHAR(5) NOT NULL COMMENT 'HH:mm',
    end_time CHAR(5) NOT NULL COMMENT 'HH:mm',
    room VARCHAR(100) NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
    INDEX idx_schedules_course (course_id),
    INDEX idx_schedules_day (day_of_week)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Schedule Overrides
CREATE TABLE IF NOT EXISTS schedule_overrides (
    id INT AUTO_INCREMENT PRIMARY KEY,
    course_id INT NOT NULL,
    schedule_id INT NULL,
    override_date VARCHAR(10) NOT NULL COMMENT 'YYYY-MM-DD',
    type ENUM('cancelled','rescheduled','extra_class') NOT NULL,
    new_start_time CHAR(5) NULL COMMENT 'HH:mm',
    new_end_time CHAR(5) NULL COMMENT 'HH:mm',
    new_room VARCHAR(100) NULL,
    note TEXT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
    FOREIGN KEY (schedule_id) REFERENCES course_schedules(id) ON DELETE SET NULL,
    INDEX idx_overrides_date (override_date),
    INDEX idx_overrides_course (course_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Attendance Logs
CREATE TABLE IF NOT EXISTS attendance_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    course_id INT NULL,
    log_date VARCHAR(10) NOT NULL COMMENT 'YYYY-MM-DD',
    status ENUM('hadir','izin','sakit','alfa') NOT NULL,
    note TEXT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL,
    INDEX idx_attendance_course_date (course_id, log_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Tasks
CREATE TABLE IF NOT EXISTS tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    course_id INT NULL,
    title VARCHAR(255) NOT NULL,
    type ENUM('individu','kelompok','kuis','uts','uas','pribadi') NOT NULL DEFAULT 'individu',
    deadline_at DATETIME NOT NULL,
    status ENUM('belum','dikerjain','selesai') NOT NULL DEFAULT 'belum',
    progress_pct TINYINT NOT NULL DEFAULT 0,
    notes TEXT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL,
    INDEX idx_tasks_status_deadline (status, deadline_at),
    INDEX idx_tasks_course (course_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Task Steps (Subtasks)
CREATE TABLE IF NOT EXISTS task_steps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NOT NULL,
    title VARCHAR(255) NOT NULL,
    assignee VARCHAR(255) NULL,
    target_date VARCHAR(10) NULL,
    is_done TINYINT NOT NULL DEFAULT 0,
    sort_order INT NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    INDEX idx_task_steps_task (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Reminders
CREATE TABLE IF NOT EXISTS reminders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    task_id INT NULL,
    type VARCHAR(50) NOT NULL,
    remind_at DATETIME NOT NULL,
    expires_at DATETIME NULL,
    status ENUM('pending','sent','done','expired','cancelled') NOT NULL DEFAULT 'pending',
    wa_message_id VARCHAR(128) NULL,
    payload JSON NULL,
    marker_key VARCHAR(64) NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    sent_at DATETIME NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
    INDEX idx_reminders_status_remind (status, remind_at),
    INDEX idx_reminders_wa_msg (wa_message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. Quick Notes
CREATE TABLE IF NOT EXISTS notes (
    id INT AUTO_INCREMENT PRIMARY KEY,
    course_id INT NULL,
    content TEXT NOT NULL,
    tags VARCHAR(255) NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL,
    INDEX idx_notes_course (course_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. Course Materials Vault
CREATE TABLE IF NOT EXISTS course_materials (
    id INT AUTO_INCREMENT PRIMARY KEY,
    course_id INT NULL,
    title VARCHAR(255) NOT NULL,
    original_filename VARCHAR(255) NOT NULL,
    mime_type VARCHAR(100) NOT NULL,
    file_path VARCHAR(500) NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    last_accessed_at DATETIME NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE SET NULL,
    INDEX idx_materials_course (course_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. Pending Actions (2-phase confirmation)
CREATE TABLE IF NOT EXISTS pending_actions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    chat_jid VARCHAR(128) NOT NULL,
    action_type VARCHAR(64) NOT NULL,
    payload JSON NULL,
    summary TEXT NULL,
    status ENUM('pending','confirmed','cancelled','expired') NOT NULL DEFAULT 'pending',
    expires_at DATETIME NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_pending_chat_status (chat_jid, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 11. Assistant Messages (Short-term chat history)
CREATE TABLE IF NOT EXISTS assistant_messages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    chat_jid VARCHAR(128) NOT NULL,
    role ENUM('user','model') NOT NULL,
    message MEDIUMTEXT NOT NULL,
    wa_message_id VARCHAR(128) NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_assistant_messages_chat (chat_jid, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 12. Long-Term User Memories (Preferences & Personal Facts)
CREATE TABLE IF NOT EXISTS user_memories (
    id INT AUTO_INCREMENT PRIMARY KEY,
    fact_key VARCHAR(120) NOT NULL UNIQUE,
    category VARCHAR(50) NOT NULL DEFAULT 'umum',
    fact_value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_memories_category (category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 13. Daily Expenses Tracker
CREATE TABLE IF NOT EXISTS expenses (
    id INT AUTO_INCREMENT PRIMARY KEY,
    amount BIGINT NOT NULL,
    category VARCHAR(50) NOT NULL DEFAULT 'lainnya',
    description VARCHAR(255) NOT NULL,
    spent_at DATETIME NOT NULL,
    source VARCHAR(30) NOT NULL DEFAULT 'chat',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_expenses_spent_at (spent_at),
    INDEX idx_expenses_category (category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
