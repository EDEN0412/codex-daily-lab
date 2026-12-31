import type { DatabaseSync } from "node:sqlite";

const keyLifetimeMs = 10 * 60 * 1_000;
const maxKeys = 1_000;

type ExistingResult<T> = { status: "replayed"; value: T; expiresAt: number } | { status: "conflict" };
type Result<T> = ExistingResult<T> | { status: "created"; value: T; expiresAt: number } | { status: "full" };

export class TaskIdempotency<T> {
  constructor(
    private readonly database: DatabaseSync,
    private readonly scope: string,
  ) {}

  create(key: string, title: string, createTask: () => T, now?: number): Result<T> {
    const fingerprint = JSON.stringify(title);
    const existing = this.findActive(key, fingerprint, now ?? Date.now());
    if (existing) {
      return existing;
    }

    this.database.exec("BEGIN IMMEDIATE");
    try {
      // A key can be created or expire while waiting for the write lock.
      const lockedAt = now ?? Date.now();
      const result = this.findActive(key, fingerprint, lockedAt)
        ?? this.createWithKey(key, fingerprint, createTask, lockedAt);
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) {
        this.database.exec("ROLLBACK");
      }
      throw error;
    }
  }

  private findActive(key: string, fingerprint: string, now: number): ExistingResult<T> | undefined {
    const existing = this.database.prepare(
      "SELECT fingerprint, response_json, expires_at FROM task_idempotency WHERE scope = ? AND key = ? AND expires_at > ?",
    ).get(this.scope, key, now);
    if (existing) {
      return existing.fingerprint === fingerprint
        ? { status: "replayed", value: JSON.parse(existing.response_json as string) as T, expiresAt: existing.expires_at as number }
        : { status: "conflict" };
    }
  }

  private createWithKey(key: string, fingerprint: string, createTask: () => T, now: number): Result<T> {
    this.database.prepare("DELETE FROM task_idempotency WHERE expires_at <= ?").run(now);
    const count = this.database.prepare(
      "SELECT COUNT(*) AS count FROM task_idempotency WHERE scope = ?",
    ).get(this.scope);
    if (Number(count?.count) >= maxKeys) {
      return { status: "full" };
    }

    const value = createTask();
    const expiresAt = now + keyLifetimeMs;
    this.database.prepare(
      "INSERT INTO task_idempotency (scope, key, fingerprint, response_json, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).run(this.scope, key, fingerprint, JSON.stringify(value), expiresAt);
    return { status: "created", value, expiresAt };
  }
}
