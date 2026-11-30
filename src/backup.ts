import { chmod, link, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

async function backupDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  if (sourcePath.trim() === "" || sourcePath === ":memory:") {
    throw new Error("TASK_DB_PATH must identify an existing SQLite file");
  }

  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  if (source === destination) {
    throw new Error("Backup destination must be different from the source");
  }
  if (!(await stat(source)).isFile()) {
    throw new Error("TASK_DB_PATH must identify a regular file");
  }

  // Keep unfinished backups private and on the same filesystem as their destination.
  const directory = await mkdtemp(join(dirname(destination), ".task-backup-"));
  try {
    const temporary = join(directory, "snapshot.sqlite");
    const database = new DatabaseSync(source, { readOnly: true });
    try {
      database.exec("PRAGMA busy_timeout = 5000");
      await backup(database, temporary);
    } finally {
      database.close();
    }

    const snapshot = new DatabaseSync(temporary, { readOnly: true });
    try {
      const checks = snapshot.prepare("PRAGMA integrity_check").all();
      if (checks.length !== 1 || checks[0].integrity_check !== "ok") {
        throw new Error("SQLite backup failed its integrity check");
      }
    } finally {
      snapshot.close();
    }

    await chmod(temporary, 0o600);
    // Publish the complete file atomically without replacing an existing destination.
    await link(temporary, destination);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].trim() === "") {
    throw new Error("Usage: TASK_DB_PATH=<database-file> npm run backup -- <destination-file>");
  }
  const destination = args[0];
  await backupDatabase(process.env.TASK_DB_PATH ?? "", destination);
  console.log(`SQLite backup created: ${resolve(destination)}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "SQLite backup failed");
  process.exitCode = 1;
});
