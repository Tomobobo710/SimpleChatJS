// Database configuration and setup
const Database = require("better-sqlite3");
const path = require("path");
const { log } = require("../utils/logger");
const fs = require("fs");
const { getUserdataDir } = require("../utils/pathUtils");

// Ensure userdata directory exists
const userdataDir = getUserdataDir();
if (!fs.existsSync(userdataDir)) {
    fs.mkdirSync(userdataDir, { recursive: true });
}

// Database file path
const dbPath = path.join(userdataDir, "chats.db");

// Database connection - initialize immediately with basic connection
// This ensures db is never undefined when imported
let db = new Database(dbPath);

// Read-performance pragmas. The default better-sqlite3 page cache is only
// 2000 pages (~8MB), which makes the first history read of a huge chat
// (large messages table in a 600MB+ file) hit disk hard after a cold start.
// WAL (persisted) + mmap + a 128MB page cache cut that cold first-load
// dramatically while leaving stored data untouched.
db.pragma("journal_mode = WAL");
db.pragma("mmap_size = 2147483648");
db.pragma("cache_size = -131072");

// Initialize database schema
function initializeDatabase() {
    return new Promise((resolve, reject) => {
        try {
            db.exec(`CREATE TABLE IF NOT EXISTS chats (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                project_id TEXT DEFAULT NULL
            )`);

db.exec(`CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);

            db.exec(`CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                original_message_id INTEGER,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                turn_id TEXT,
                parent_turn_id TEXT,
                tool_calls TEXT,
                tool_call_id TEXT,
                tool_name TEXT,
                reasoning TEXT,
                edit_count INTEGER DEFAULT 0,
                edited_at DATETIME,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                original_content TEXT,
                file_metadata TEXT,
                error_state TEXT DEFAULT NULL,
                edit_history TEXT DEFAULT '[]',
                active_edit_version INTEGER DEFAULT 0,
                turn_type TEXT DEFAULT NULL,
                debug_data TEXT DEFAULT NULL,
                debug_summary TEXT DEFAULT NULL,
                FOREIGN KEY (chat_id) REFERENCES chats (id)
            )`);

            // Indexes for lineage-based lookups used by branch navigation
            // and history filtering.
            db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chat_turn ON messages(chat_id, turn_id)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chat_parent ON messages(chat_id, parent_turn_id)");
            // Row order within a chat (goal laps are id ranges); the second finds compactions.
            db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id)");
            db.exec("CREATE INDEX IF NOT EXISTS idx_messages_chat_type ON messages(chat_id, turn_type)");

            // Persisted branch navigation selections per chat. Keys are
            // `${chatId}::parentKey` (parentKey = 'root' or a turn_id).
            // One row per (chat_id, parent_key); chat delete cleans up
            // explicitly to match the messages table pattern.
            db.exec(`CREATE TABLE IF NOT EXISTS chat_branch_selections (
                chat_id TEXT NOT NULL,
                parent_key TEXT NOT NULL,
                selected_turn_id TEXT NOT NULL,
                PRIMARY KEY (chat_id, parent_key)
            )`);

            // Shadow-git checkpoint records for project-scoped chats. One row
            // per REQUEST/RESPONSE turn barrier; status tracks the async git
            // operation (pending while committing, done/error after).
            db.exec(`CREATE TABLE IF NOT EXISTS checkpoints (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id TEXT NOT NULL,
                turn_id TEXT,
                kind TEXT NOT NULL,
                commit_hash TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                error TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            db.exec("CREATE INDEX IF NOT EXISTS idx_checkpoints_chat ON checkpoints(chat_id, created_at)");

            // Goal mode: a goal is a loop over its own chat (hidden from the chat list).
            db.exec(`CREATE TABLE IF NOT EXISTS goals (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                chat_id TEXT NOT NULL,
                config TEXT NOT NULL,
                status TEXT NOT NULL,
                reason TEXT,
                queued TEXT NOT NULL DEFAULT '[]',
                last_turn_id TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            db.exec(`CREATE TABLE IF NOT EXISTS goal_laps (
                goal_id TEXT NOT NULL,
                number INTEGER NOT NULL,
                request_turn_id TEXT,
                response_turn_id TEXT,
                status TEXT NOT NULL,
                error TEXT,
                files_changed INTEGER,
                title TEXT,
                after_message_id INTEGER NOT NULL DEFAULT 0,
                before_commit TEXT,
                after_commit TEXT,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                PRIMARY KEY (goal_id, number)
            )`);

            // Added after goal mode first shipped.
            const lapColumns = db.prepare("PRAGMA table_info(goal_laps)").all().map((c) => c.name);
            if (!lapColumns.includes('nudge_turns')) db.exec("ALTER TABLE goal_laps ADD COLUMN nudge_turns TEXT NOT NULL DEFAULT '[]'");

            log("[DB] Database initialized successfully");
            resolve();
        } catch (err) {
            log("[DB] Error initializing database:", err.message);
            reject(err);
        }
    });
}

// Graceful database shutdown
function closeDatabase() {
    return new Promise((resolve) => {
        try {
            if (db) {
                db.close();
                log("[DATABASE] Closed successfully.");
            }
            resolve();
        } catch (err) {
            log("[DATABASE] Error closing database:", err.message);
            resolve();
        }
    });
}

module.exports = {
    db, // Export the database instance directly
    initializeDatabase,
    closeDatabase
};
