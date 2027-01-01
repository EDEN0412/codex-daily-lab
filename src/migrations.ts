import type { DatabaseSync } from "node:sqlite";

const tasksTable = `CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title_json TEXT NOT NULL
) STRICT`;

const idempotencyTable = `CREATE TABLE task_idempotency (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT`;

function normalizeDefinition(sql: string): string {
  return sql.replace(/\s+/g, "").toUpperCase();
}

function adoptOrCreateTable(database: DatabaseSync, name: string, definition: string): void {
  const existing = database.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name);
  if (!existing) {
    database.exec(definition);
    return;
  }
  // Version 0 includes databases created by releases before migrations existed.
  if (typeof existing.sql !== "string" ||
      normalizeDefinition(existing.sql) !== normalizeDefinition(definition)) {
    throw new Error(`Cannot adopt incompatible SQLite table: ${name}`);
  }
}

const migrations = [
  (database: DatabaseSync) => {
    adoptOrCreateTable(database, "tasks", tasksTable);
    adoptOrCreateTable(database, "task_idempotency", idempotencyTable);
  },
  (database: DatabaseSync) => {
    database.exec("CREATE INDEX task_idempotency_expires_at_idx ON task_idempotency (expires_at)");
  },
  (database: DatabaseSync) => {
    database.exec("CREATE INDEX task_idempotency_scope_expires_at_idx ON task_idempotency (scope, expires_at)");
  },
];

export function migrateDatabase(database: DatabaseSync): void {
  // Read the version after obtaining the write lock to serialize concurrent startups.
  database.exec("BEGIN IMMEDIATE");
  try {
    const version = database.prepare("PRAGMA user_version").get()?.user_version;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
      throw new Error("Invalid SQLite schema version");
    }
    if (version > migrations.length) {
      throw new Error(`SQLite schema version ${version} is newer than supported version ${migrations.length}`);
    }

    for (let next = version; next < migrations.length; next++) {
      migrations[next](database);
      database.exec(`PRAGMA user_version = ${next + 1}`);
    }
    database.exec("COMMIT");
  } catch (error) {
    if (database.isTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}
