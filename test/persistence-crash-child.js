import fs from "node:fs/promises";
import process from "node:process";
import { DurableEventLog } from "../src/persistence/event-log.js";
import { AtomicCheckpointStore } from "../src/persistence/checkpoint-store.js";
import { recoverPersistence } from "../src/persistence/recovery.js";

const [mode, directory] = process.argv.slice(2);
const runId = "crash-test-run";
const eventPath = `${directory}/events.jsonl`;
const checkpointPath = `${directory}/checkpoint.json`;

if (mode === "write") {
  await fs.mkdir(directory, { recursive: true });
  const eventLog = new DurableEventLog({ filePath: eventPath, runId });
  const event = eventLog.append("test.started", { value: "persisted" });
  const checkpointStore = new AtomicCheckpointStore(checkpointPath, { crashPoint: "after-temp-write" });
  await checkpointStore.write({
    runId,
    lastEventSeq: event.seq,
    lastEventId: event.id,
    lastEventHash: event.eventHash,
    state: { phase: "after-event" },
    metadata: {},
    updatedAt: new Date().toISOString()
  });
  process.exit(99);
}

if (mode === "recover") {
  const eventLog = new DurableEventLog({ filePath: eventPath, runId });
  const checkpointStore = new AtomicCheckpointStore(checkpointPath);
  const checkpointBefore = await checkpointStore.read();
  const temporaryPathsBefore = await checkpointStore.incompleteTemporaryWrites();
  const temporaryBefore = temporaryPathsBefore.length === 0
    ? null
    : JSON.parse(await fs.readFile(temporaryPathsBefore[0], "utf8"));
  const recovered = await recoverPersistence({ eventLog, checkpointStore, runId });
  const checkpointAfter = await checkpointStore.read();
  console.log(JSON.stringify({
    replayCount: recovered.eventsToReplay.length,
    eventCount: recovered.consistency.eventCount,
    incompleteCheckpointWrites: recovered.consistency.incompleteCheckpointWrites,
    checkpointLastEventSeqBefore: recovered.consistency.checkpointLastEventSeq,
    checkpointBefore: checkpointBefore ?? null,
    temporaryBefore,
    checkpointAfter: checkpointAfter ?? null
  }));
  process.exit(0);
}

if (mode === "verify") {
  const checkpoint = await new AtomicCheckpointStore(checkpointPath).read();
  console.log(JSON.stringify({ checkpoint }));
  process.exit(0);
}

throw new Error(`unknown mode: ${mode}`);
