import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { copyDatabaseSnapshot } from "./sqlite-snapshot.js";
import { openTaskDatabase } from "./task-store.js";

function validateTaskSnapshot(path: string): void {
  const snapshot = new DatabaseSync(path, { readOnly: true });
  try {
    snapshot.prepare("SELECT id, title_json FROM tasks LIMIT 1").get();
    snapshot.prepare(
      "SELECT scope, key, fingerprint, response_json, expires_at FROM task_idempotency LIMIT 1",
    ).get();
  } finally {
    snapshot.close();
  }

  // Check migration compatibility on the private copy, then leave a standalone database file.
  const database = openTaskDatabase(path);
  try {
    database.exec("PRAGMA journal_mode = DELETE");
  } finally {
    database.close();
  }
}

async function rejectDestinationSidecars(destination: string): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await lstat(destination + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    throw new Error(`Restore destination has an existing SQLite sidecar: ${destination + suffix}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args.some((arg) => arg.trim() === "" || arg === ":memory:")) {
    throw new Error("Usage: npm run restore -- <backup-file> <new-database-file>");
  }
  const [source, destination] = args.map((arg) => resolve(arg));
  await copyDatabaseSnapshot(source, destination, "restore", async (temporary) => {
    validateTaskSnapshot(temporary);
    await rejectDestinationSidecars(destination);
  });
  console.log(`SQLite database restored: ${destination}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "SQLite restore failed");
  process.exitCode = 1;
});
