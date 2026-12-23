import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableEventLog } from "../src/persistence/event-log.js";
import { AtomicCheckpointStore } from "../src/persistence/checkpoint-store.js";
import { assertContiguousEvents, recoverPersistence } from "../src/persistence/recovery.js";

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nightwatch-persistence-"));
  const eventPath = path.join(directory, "events.jsonl");
  const checkpointPath = path.join(directory, "checkpoint.json");
  return { directory, eventPath, checkpointPath, runId: "test-run" };
}

async function checkpointFor(store, event, runId, state = {}) {
  return store.write({
    runId,
    lastEventSeq: event.seq,
    lastEventId: event.id,
    lastEventHash: event.eventHash,
    state,
    metadata: {},
    updatedAt: new Date().toISOString()
  });
}

test("normal writes are timestamped, ordered, durable and redacted", async () => {
  const { directory, eventPath, checkpointPath, runId } = await fixture();
  const eventLog = new DurableEventLog({ filePath: eventPath, runId, secretValues: ["actual-secret"] });
  const first = eventLog.append("run.started", { token: "actual-secret", message: "Bearer actual-secret" });
  const second = eventLog.append("run.note", { value: "safe" });
  const checkpointStore = new AtomicCheckpointStore(checkpointPath);
  await checkpointFor(checkpointStore, second, runId, { phase: "recorded" });
  const rawEvents = await fs.readFile(eventPath, "utf8");
  const rawCheckpoint = await fs.readFile(checkpointPath, "utf8");
  assert.deepEqual(eventLog.list().map((event) => event.seq), [first.seq, second.seq]);
  assert.match(first.recordedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.doesNotMatch(rawEvents, /actual-secret/);
  assert.doesNotMatch(rawCheckpoint, /actual-secret/);
  assert.equal((await checkpointStore.read()).lastEventSeq, second.seq);
  await fs.rm(directory, { recursive: true, force: true });
});

test("restart recovery replays events after the last checkpoint", async () => {
  const { directory, eventPath, checkpointPath, runId } = await fixture();
  const eventLog = new DurableEventLog({ filePath: eventPath, runId });
  const first = eventLog.append("run.started", { phase: "one" });
  const checkpointStore = new AtomicCheckpointStore(checkpointPath);
  await checkpointFor(checkpointStore, first, runId);
  const second = eventLog.append("run.progress", { phase: "two" });
  const restartedLog = new DurableEventLog({ filePath: eventPath, runId });
  const recovered = await recoverPersistence({
    eventLog: restartedLog,
    checkpointStore: new AtomicCheckpointStore(checkpointPath),
    runId
  });
  assert.deepEqual(recovered.eventsToReplay.map((event) => event.seq), [second.seq]);
  assert.equal(recovered.consistency.checkpointBehind, true);
  assert.equal((await new AtomicCheckpointStore(checkpointPath).read()).lastEventSeq, second.seq);
  await fs.rm(directory, { recursive: true, force: true });
});

test("interrupted checkpoint persistence is recovered by a fresh process", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nightwatch-crash-"));
  const child = path.join(process.cwd(), "test", "persistence-crash-child.js");
  const crashed = spawnSync(process.execPath, [child, "write", directory], { encoding: "utf8" });
  assert.notEqual(crashed.status, 0);
  const recovered = spawnSync(process.execPath, [child, "recover", directory], { encoding: "utf8" });
  assert.equal(recovered.status, 0, recovered.stderr);
  const result = JSON.parse(recovered.stdout);
  assert.equal(result.replayCount, 1);
  assert.equal(result.eventCount, 1);
  assert.equal(result.incompleteCheckpointWrites, true);
  assert.equal(result.checkpointLastEventSeqBefore, -1);
  assert.equal(result.checkpointBefore, null);
  assert.equal(result.temporaryBefore.lastEventSeq, 0);
  assert.equal(result.checkpointAfter.lastEventSeq, 0);
  assert.equal(result.checkpointAfter.lastEventId, result.temporaryBefore.lastEventId);
  const verifiedByFreshProcess = spawnSync(process.execPath, [child, "verify", directory], { encoding: "utf8" });
  assert.equal(verifiedByFreshProcess.status, 0, verifiedByFreshProcess.stderr);
  const verification = JSON.parse(verifiedByFreshProcess.stdout);
  assert.equal(verification.checkpoint.lastEventSeq, 0);
  assert.equal(verification.checkpoint.lastEventId, result.checkpointAfter.lastEventId);
  await fs.rm(directory, { recursive: true, force: true });
});

test("corrupted checkpoint is rejected", async () => {
  const { directory, eventPath, checkpointPath, runId } = await fixture();
  const eventLog = new DurableEventLog({ filePath: eventPath, runId });
  eventLog.append("run.started");
  await fs.writeFile(checkpointPath, "{\"checkpointVersion\":1,", "utf8");
  await assert.rejects(
    () => recoverPersistence({ eventLog, checkpointStore: new AtomicCheckpointStore(checkpointPath), runId }),
    /CHECKPOINT_CORRUPT/
  );
  await fs.rm(directory, { recursive: true, force: true });
});

test("corrupted event log is rejected in strict mode", async () => {
  const { directory, eventPath, runId } = await fixture();
  const eventLog = new DurableEventLog({ filePath: eventPath, runId });
  eventLog.append("run.started", { value: "valid" });
  await fs.appendFile(eventPath, "{\"incomplete\":", "utf8");
  assert.throws(
    () => new DurableEventLog({ filePath: eventPath, runId }),
    /MEV_CORRUPT_PERSISTENCE|invalid|corrupt|quarantined/i
  );
  await fs.rm(directory, { recursive: true, force: true });
});

test("checkpoint ahead of the event log is rejected", async () => {
  const { directory, eventPath, checkpointPath, runId } = await fixture();
  const eventLog = new DurableEventLog({ filePath: eventPath, runId });
  const event = eventLog.append("run.started");
  const checkpointStore = new AtomicCheckpointStore(checkpointPath);
  await checkpointStore.write({
    runId,
    lastEventSeq: event.seq + 1,
    lastEventId: "missing-event",
    lastEventHash: "missing-hash",
    state: {},
    metadata: {},
    updatedAt: new Date().toISOString()
  });
  await assert.rejects(
    () => recoverPersistence({ eventLog, checkpointStore, runId }),
    /CHECKPOINT_AHEAD_OF_EVENT_LOG/
  );
  await fs.rm(directory, { recursive: true, force: true });
});

test("event sequence gaps are rejected without skipping records", () => {
  assert.throws(
    () => assertContiguousEvents([{ seq: 0 }, { seq: 2 }]),
    /EVENT_SEQUENCE_INCONSISTENT/
  );
});

test("checkpoint replacement leaves a valid complete record", async () => {
  const { directory, checkpointPath, runId } = await fixture();
  const store = new AtomicCheckpointStore(checkpointPath);
  await store.write({
    runId,
    lastEventSeq: -1,
    state: { phase: "empty" },
    metadata: {},
    updatedAt: new Date().toISOString()
  });
  const record = await store.read();
  assert.equal(record.lastEventSeq, -1);
  const temporary = await store.incompleteTemporaryWrites();
  assert.deepEqual(temporary, []);
  await fs.rm(directory, { recursive: true, force: true });
});

const packageRoot = path.resolve(process.cwd());
execFileSync(process.execPath, ["--check", path.join(packageRoot, "src", "persistence", "event-log.js")]);
