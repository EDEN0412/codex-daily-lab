import { DatabaseSync } from "node:sqlite";
import { migrateDatabase } from "./migrations.js";

export interface Task {
  id: number;
  title: string;
}

interface TaskRow {
  id: number;
  title_json: string;
}

function toTask(row: TaskRow): Task {
  return { id: row.id, title: JSON.parse(row.title_json) as string };
}

export function openTaskDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    migrateDatabase(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export class TaskStore {
  constructor(private readonly database: DatabaseSync) {}

  values(): Task[] {
    const rows = this.database.prepare("SELECT id, title_json FROM tasks ORDER BY id").all();
    return (rows as unknown as TaskRow[]).map(toTask);
  }

  get(id: number): Task | undefined {
    const row = this.database.prepare("SELECT id, title_json FROM tasks WHERE id = ?").get(id);
    return row ? toTask(row as unknown as TaskRow) : undefined;
  }

  update(id: number, title: string): Task | undefined {
    const row = this.database.prepare(
      "UPDATE tasks SET title_json = ? WHERE id = ? RETURNING id, title_json",
    ).get(JSON.stringify(title), id);
    return row ? toTask(row as unknown as TaskRow) : undefined;
  }

  delete(id: number): boolean {
    return Number(this.database.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes) > 0;
  }

  create(title: string): Task {
    return this.createBatch([title])[0];
  }

  createBatch(titles: string[]): Task[] {
    // JSON preserves all accepted JavaScript strings, including escaped UTF-16 code units.
    const placeholders = titles.map(() => "(?)").join(", ");
    const rows = this.database.prepare(
      `INSERT INTO tasks (title_json) VALUES ${placeholders} RETURNING id, title_json`,
    ).all(...titles.map((title) => JSON.stringify(title)));
    return (rows as unknown as TaskRow[]).map(toTask).sort((a, b) => a.id - b.id);
  }
}
