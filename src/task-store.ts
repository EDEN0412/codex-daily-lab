import { DatabaseSync } from "node:sqlite";
import { migrateDatabase } from "./migrations.js";

export interface Task {
  id: number;
  title: string;
}

const exportBatchSize = 100;
const minimumSqliteId = -(2n ** 63n);
const maximumSqliteId = 2n ** 63n - 1n;
const titleMatch = " AND task_title_contains(title_json, ?)";

interface TaskRow {
  id: number;
  title_json: string;
}

interface TaskPageOptions {
  after?: number;
  from: number;
  limit: number;
  through?: number;
  order: "asc" | "desc";
  term?: string;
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
  constructor(private readonly database: DatabaseSync) {
    database.function("task_title_contains", { deterministic: true }, (title, term) => {
      const text = JSON.parse(title as string) as string;
      // Keep both arguments JSON-encoded across SQLite to preserve embedded null characters.
      return Number(text.normalize("NFC").toLowerCase().includes(JSON.parse(term as string) as string));
    });
  }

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
    return this.database.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes !== 0;
  }

  taskIdCeiling(through = Number.MAX_SAFE_INTEGER): number {
    const latest = this.database.prepare("SELECT id FROM tasks ORDER BY id DESC LIMIT 1").get();
    return Math.min(Math.max(0, (latest?.id as number | undefined) ?? 0), through);
  }

  countInRange(from: number, through: number, term?: string): number {
    const filter = term === undefined ? "" : titleMatch;
    const parameters = term === undefined ? [] : [JSON.stringify(term)];
    const row = this.database.prepare(
      `SELECT COUNT(*) AS total FROM tasks WHERE id >= ? AND id <= ?${filter}`,
    ).get(from, through, ...parameters) as { total: number };
    return row.total;
  }

  page({ after, from, limit, through, order, term }: TaskPageOptions): {
    tasks: Task[];
    nextAfter: number | null;
  } {
    const descending = order === "desc";
    const lower = !descending && after !== undefined && after >= from ? BigInt(after) + 1n : from;
    const upper = descending && after !== undefined ? Math.min(through ?? after, after - 1) : through ?? maximumSqliteId;
    const direction = descending ? "DESC" : "ASC";
    const filter = term === undefined ? "" : titleMatch;
    const parameters = term === undefined ? [] : [JSON.stringify(term)];
    const rows = this.database.prepare(
      `SELECT id, title_json FROM tasks WHERE id >= ? AND id <= ?${filter} ORDER BY id ${direction} LIMIT ?`,
    ).all(lower, upper, ...parameters, limit + 1) as unknown as TaskRow[];
    return {
      tasks: rows.slice(0, limit).map(toTask),
      nextAfter: rows.length > limit ? rows[limit - 1].id : null,
    };
  }

  exportSnapshot(after?: number, through?: number): { through: number; tasks: Iterable<Task> } {
    // AUTOINCREMENT lets a resumed export keep the original ID ceiling while new tasks are added.
    const lastId = this.taskIdCeiling(through);
    const page = this.database.prepare(
      "SELECT id, title_json FROM tasks WHERE id >= ? AND id <= ? ORDER BY id LIMIT ?",
    );
    const tasks = (function* (): Generator<Task> {
      let firstId = after === undefined ? minimumSqliteId : BigInt(after) + 1n;
      while (firstId <= lastId) {
        const rows = page.all(firstId, lastId, exportBatchSize) as unknown as TaskRow[];
        if (rows.length === 0) {
          return;
        }
        for (const row of rows) {
          yield toTask(row);
        }
        firstId = BigInt(rows[rows.length - 1].id) + 1n;
      }
    })();
    return { through: lastId, tasks };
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
