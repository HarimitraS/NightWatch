
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "./nightwatch.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

const DURATION_MS = 6 * 60 * 60 * 1000;
const INTERVAL_MS = 60 * 60 * 1000;
const LOG_DIR = path.join(ROOT, "reports");
const LOG_FILE = path.join(LOG_DIR, "six-hour-session.jsonl");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timestampId() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function log(event) {
  await fs.mkdir(LOG_DIR, { recursive: true });
  await fs.appendFile(
    LOG_FILE,
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ...event
    })}\n`,
    "utf8"
  );
}

async function main() {
  const startedAt = Date.now();
  const deadline = startedAt + DURATION_MS;
  let cycle = 0;
  let stopping = false;

  const stop = () => {
    stopping = true;
    console.log("\nShutdown requested. No new cycle will start.");
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log("NIGHTWATCH SIX-HOUR SESSION");
  console.log("Started:", new Date(startedAt).toISOString());
  console.log("Ends:", new Date(deadline).toISOString());
  console.log("Interval: 60 minutes");
  console.log("Automatic approval: DISABLED");
  console.log("Automatic merge/push: DISABLED");
  console.log("Log:", LOG_FILE);

  await log({
    event: "SESSION_STARTED",
    deadline: new Date(deadline).toISOString()
  });

  try {
    while (!stopping && Date.now() < deadline) {
      cycle += 1;

      const runId = `six-hour-${timestampId()}-cycle-${cycle}`;

      console.log(`\nStarting cycle ${cycle}: ${runId}`);

      await log({
        event: "CYCLE_STARTED",
        cycle,
        runId
      });

      let result;

      try {
        result = await runCommand({
          command: "run",
          runId
        });
      } catch (error) {
        await log({
          event: "CYCLE_ERROR",
          cycle,
          runId,
          error: error instanceof Error ? error.message : String(error)
        });

        throw error;
      }

      const status = result?.status ?? "unknown";

      console.log(`Cycle ${cycle} status: ${status}`);

      await log({
        event: "CYCLE_FINISHED",
        cycle,
        runId,
        status,
        reason: result?.reason ?? null,
        state: result?.snapshot?.state ?? null
      });

      if (status === "failure" || status === "unknown") {
        throw new Error(`Cycle ${cycle} ended with status ${status}`);
      }

      if (result?.reason === "HUMAN_APPROVAL_REQUIRED") {
        console.log("Human approval required. Stopping safely.");
        break;
      }

      if (stopping || Date.now() >= deadline) break;

      const remaining = deadline - Date.now();
      const waitMs = Math.min(INTERVAL_MS, remaining);

      console.log(
        `Waiting ${Math.round(waitMs / 60000)} minutes before next cycle.`
      );

      await sleep(waitMs);
    }

    await log({
      event: "SESSION_FINISHED",
      cycles: cycle,
      elapsedMs: Date.now() - startedAt,
      stoppedEarly: stopping
    });

    console.log("\nNightWatch session ended.");
    console.log("Cycles:", cycle);
    console.log("Elapsed hours:", ((Date.now() - startedAt) / 3600000).toFixed(2));
    console.log("Session log:", LOG_FILE);
  } catch (error) {
    await log({
      event: "SESSION_FAILED",
      cycles: cycle,
      error: error instanceof Error ? error.message : String(error)
    });

    console.error("\nSESSION FAILED:", error.message);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

main();
