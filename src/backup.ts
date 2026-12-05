import { resolve } from "node:path";
import { copyDatabaseSnapshot } from "./sqlite-snapshot.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0].trim() === "") {
    throw new Error("Usage: TASK_DB_PATH=<database-file> npm run backup -- <destination-file>");
  }
  const destination = args[0];
  await copyDatabaseSnapshot(process.env.TASK_DB_PATH ?? "", destination, "backup");
  console.log(`SQLite backup created: ${resolve(destination)}`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "SQLite backup failed");
  process.exitCode = 1;
});
