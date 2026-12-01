import type { ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";

export function createRequestMetrics() {
  let completed = 0;
  let aborted = 0;
  let clientErrors = 0;
  let serverErrors = 0;
  let totalTimeMs = 0;
  let maxTimeMs = 0;

  return {
    observe(response: ServerResponse): void {
      const started = performance.now();
      response.once("close", () => {
        if (!response.writableFinished) {
          aborted++;
          return;
        }

        completed++;
        if (response.statusCode >= 500 && response.statusCode < 600) {
          serverErrors++;
        } else if (response.statusCode >= 400 && response.statusCode < 500) {
          clientErrors++;
        }
        const durationMs = performance.now() - started;
        totalTimeMs += durationMs;
        maxTimeMs = Math.max(maxTimeMs, durationMs);
      });
    },

    snapshot() {
      return {
        requests: {
          completed,
          aborted,
          clientErrors,
          serverErrors,
          errorRate: completed ? (clientErrors + serverErrors) / completed : 0,
        },
        responseTimeMs: {
          average: completed ? totalTimeMs / completed : 0,
          max: maxTimeMs,
        },
      };
    },
  };
}
