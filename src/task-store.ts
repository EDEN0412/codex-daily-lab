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

interface TaskPage {
  tasks: Task[];
  nextAfter: number | null;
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

  writeIfCurrent<T>(id: number, matches: (task: Task) => boolean, write: () => T):
    { status: "missing" | "stale" } | { status: "written"; value: T } {
    return this.inTransaction("BEGIN IMMEDIATE", () => {
      const task = this.get(id);
      if (!task) {
        return { status: "missing" };
      }
      if (!matches(task)) {
        return { status: "stale" };
      }
      return { status: "written", value: write() };
    });
  }

  taskIdCeiling(through = Number.MAX_SAFE_INTEGER): number {
    // The AUTOINCREMENT sequence survives deletions of the highest row.
    const row = this.database.prepare(`
      SELECT min(?, max(
        0,
        coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'tasks'), 0),
        coalesce((SELECT max(id) FROM tasks), 0)
      )) AS ceiling
    `).get(through) as { ceiling: number };
    return row.ceiling;
  }

  private countInRange(from: number, through: number, term?: string): number {
    const filter = term === undefined ? "" : titleMatch;
    const parameters = term === undefined ? [] : [JSON.stringify(term)];
    const row = this.database.prepare(
      `SELECT COUNT(*) AS total FROM tasks WHERE id >= ? AND id <= ?${filter}`,
    ).get(from, through, ...parameters) as { total: number };
    return row.total;
  }

  pageWithTotal(options: TaskPageOptions): TaskPage & { total: number } {
    return this.inTransaction("BEGIN", () => {
      // Read the count and the rows from the same snapshot across concurrent writes.
      const through = options.through ?? this.taskIdCeiling();
      const total = this.countInRange(options.from, through, options.term);
      const page = this.page({ ...options, through });
      return { ...page, total };
    });
  }

  private inTransaction<T>(begin: "BEGIN" | "BEGIN IMMEDIATE", action: () => T): T {
    this.database.exec(begin);
    try {
      const result = action();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec("ROLLBACK");
      }
      throw error;
    }
  }

  page({ after, from, limit, through, order, term }: TaskPageOptions): TaskPage {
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
