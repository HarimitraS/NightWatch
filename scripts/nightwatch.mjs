import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DurableEventLog } from "../src/persistence/event-log.js";
import { AtomicCheckpointStore } from "../src/persistence/checkpoint-store.js";
import { NightWatchOrchestrator, loadNightWatchConfig, resumeNightWatchOrchestrator } from "../src/workflow/orchestrator.js";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--approve") options.approve = true;
    else if (value.startsWith("--")) options[value.slice(2)] = rest[++index];
  }
  return { command, options };
}

function runPaths(config, runId) {
  const root = path.resolve(workspaceRoot, config.persistence?.root ?? "runs");
  const directory = path.join(root, runId);
  return {
    directory,
    eventPath: path.join(directory, "events.jsonl"),
    checkpointPath: path.join(directory, "checkpoint.json")
  };
}

export async function runCommand({ command, runId, configPath, approve = false, approvalId = null, services = undefined } = {}) {
  if (command !== "run" && command !== "resume") throw new Error("usage: run or resume");
  if (typeof runId !== "string" || runId.length === 0) throw new Error("--run-id is required");
  const config = loadNightWatchConfig(configPath);
  const paths = runPaths(config, runId);
  await fs.mkdir(paths.directory, { recursive: true });
  const eventLog = new DurableEventLog({ filePath: paths.eventPath, runId });
  const checkpointStore = new AtomicCheckpointStore(paths.checkpointPath);
  if (command === "run") {
    return new NightWatchOrchestrator({ runId, eventLog, checkpointStore, config, services }).run();
  }
  const orchestrator = await resumeNightWatchOrchestrator({ runId, eventLog, checkpointStore, config, services });
  const recovered = await orchestrator.run();
  if (approve && recovered.reason === "HUMAN_APPROVAL_REQUIRED") {
    return orchestrator.resumeWithApproval({ approved: true, source: "human", id: approvalId });
  }
  return recovered;
}

const { command, options } = parseArgs(process.argv.slice(2));
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath === modulePath) {
  try {
    const result = await runCommand({
      command,
      runId: options["run-id"],
      configPath: options.config ? path.resolve(options.config) : undefined,
      approve: options.approve === true,
      approvalId: options["approval-id"] ?? null
    });
    console.log(JSON.stringify(result, null, 2));
    if (!["success", "no_action"].includes(result.status)) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ status: "failure", error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  }
}
