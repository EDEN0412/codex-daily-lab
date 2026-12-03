import type { ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";

const responseTimeLimitsMs = [10, 50, 100, 250, 500, 1000, null] as const;

class RequestTotals {
  private completed = 0;
  private aborted = 0;
  private clientErrors = 0;
  private serverErrors = 0;
  private totalTimeMs = 0;
  private maxTimeMs = 0;
  private readonly responseTimeCounts = responseTimeLimitsMs.map(() => 0);

  record(status: number | undefined, durationMs: number, bucketIndex: number): void {
    if (status === undefined) {
      this.aborted++;
      return;
    }

    this.completed++;
    if (status >= 500 && status < 600) {
      this.serverErrors++;
    } else if (status >= 400 && status < 500) {
      this.clientErrors++;
    }
    this.responseTimeCounts[bucketIndex]++;
    this.totalTimeMs += durationMs;
    this.maxTimeMs = Math.max(this.maxTimeMs, durationMs);
  }

  snapshot() {
    return {
      requests: {
        completed: this.completed,
        aborted: this.aborted,
        clientErrors: this.clientErrors,
        serverErrors: this.serverErrors,
        errorRate: this.completed ? (this.clientErrors + this.serverErrors) / this.completed : 0,
      },
      responseTimeMs: {
        average: this.completed ? this.totalTimeMs / this.completed : 0,
        max: this.maxTimeMs,
        buckets: responseTimeLimitsMs.map((upperBoundMs, index) => ({
          upperBoundMs,
          count: this.responseTimeCounts[index],
        })),
      },
    };
  }
}

export function createRequestMetrics(knownPaths: readonly string[]) {
  const totals = new RequestTotals();
  const unmatched = new RequestTotals();
  const routes = new Map(knownPaths.map((path) => [path, new RequestTotals()]));

  return {
    observe(response: ServerResponse, path: string | undefined): void {
      const route = routes.get(path ?? "") ?? unmatched;
      const started = performance.now();
      response.once("close", () => {
        const status = response.writableFinished ? response.statusCode : undefined;
        const durationMs = performance.now() - started;
        const bucketIndex = responseTimeLimitsMs.findIndex((limit) => limit === null || durationMs <= limit);
        totals.record(status, durationMs, bucketIndex);
        route.record(status, durationMs, bucketIndex);
      });
    },

    snapshot() {
      return {
        ...totals.snapshot(),
        routes: {
          ...Object.fromEntries(Array.from(routes, ([path, route]) => [path, route.snapshot()])),
          unmatched: unmatched.snapshot(),
        },
      };
    },
  };
}
