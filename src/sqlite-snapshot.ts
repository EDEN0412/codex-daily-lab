import { chmod, link, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

export async function copyDatabaseSnapshot(
  sourcePath: string,
  destinationPath: string,
  operation: "backup" | "restore",
  validate?: (temporaryPath: string) => Promise<void> | void,
): Promise<void> {
  const sourceLabel = operation === "backup" ? "TASK_DB_PATH" : "Restore source";
  if (sourcePath.trim() === "" || sourcePath === ":memory:") {
    throw new Error(`${sourceLabel} must identify an existing SQLite file`);
  }

  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  if (source === destination) {
    throw new Error("Destination must be different from the source");
  }
  if (!(await stat(source)).isFile()) {
    throw new Error(`${sourceLabel} must identify a regular file`);
  }

  // Keep unfinished copies private and on the same filesystem as their destination.
  const directory = await mkdtemp(join(dirname(destination), `.task-${operation}-`));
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
        throw new Error("SQLite snapshot failed its integrity check");
      }
    } finally {
      snapshot.close();
    }

    await validate?.(temporary);
    await chmod(temporary, 0o600);
    // Publish the complete file atomically without replacing an existing destination.
    await link(temporary, destination);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
