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

  page(after: number, limit: number): { tasks: Task[]; nextAfter: number | null } {
    const rows = this.database.prepare(
      "SELECT id, title_json FROM tasks WHERE id > ? ORDER BY id LIMIT ?",
    ).all(after, limit + 1) as unknown as TaskRow[];
    return {
      tasks: rows.slice(0, limit).map(toTask),
      nextAfter: rows.length > limit ? rows[limit - 1].id : null,
    };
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
