import { redactSecrets } from "./event-log.js";

function eventSequence(event) {
  return event.seq;
}

function eventData(event) {
  return event.content?.data ?? {};
}

function eventHash(event) {
  return event?.eventHash ?? null;
}

export function assertContiguousEvents(events) {
  for (let index = 0; index < events.length; index += 1) {
    const expected = index;
    const actual = eventSequence(events[index]);
    if (!Number.isInteger(actual) || actual !== expected) {
      throw new Error(`EVENT_SEQUENCE_INCONSISTENT: expected ${expected}, received ${actual}`);
    }
  }
}

export async function recoverPersistence({ eventLog, checkpointStore, runId, state = null, metadata, now = () => new Date().toISOString(), secretValues = [] }) {
  const events = eventLog.list();
  assertContiguousEvents(events);
  const checkpoint = await checkpointStore.read();
  const temporaryWrites = await checkpointStore.incompleteTemporaryWrites();

  if (checkpoint !== undefined && checkpoint.runId !== runId) {
    throw new Error("CHECKPOINT_RUN_MISMATCH: checkpoint belongs to another run");
  }

  const lastEventSeq = events.length === 0 ? -1 : events.at(-1).seq;
  if (checkpoint !== undefined && checkpoint.lastEventSeq > lastEventSeq) {
    throw new Error("CHECKPOINT_AHEAD_OF_EVENT_LOG: checkpoint references an absent event");
  }

  if (checkpoint !== undefined && checkpoint.lastEventSeq >= 0) {
    const checkpointEvent = events[checkpoint.lastEventSeq];
    if (checkpointEvent === undefined || checkpoint.lastEventId !== checkpointEvent.id || checkpoint.lastEventHash !== eventHash(checkpointEvent)) {
      throw new Error("CHECKPOINT_EVENT_MISMATCH: checkpoint does not identify the recorded event");
    }
  }

  const replayFrom = checkpoint?.lastEventSeq ?? -1;
  const eventsToReplay = events.filter((event) => event.seq > replayFrom);
  const latest = events.at(-1);
  const recovered = {
    runId,
    checkpoint,
    events,
    eventsToReplay,
    temporaryWrites,
    consistency: {
      eventCount: events.length,
      lastEventSeq,
      checkpointLastEventSeq: checkpoint?.lastEventSeq ?? -1,
      checkpointBehind: eventsToReplay.length > 0,
      checkpointAhead: false,
      incompleteCheckpointWrites: temporaryWrites.length > 0
    }
  };

  if (eventsToReplay.length > 0 || checkpoint === undefined) {
    const latestData = latest === undefined ? {} : eventData(latest);
    await checkpointStore.write({
      runId,
      lastEventSeq,
      lastEventId: latest?.id ?? null,
      lastEventHash: eventHash(latest),
      state: redactSecrets(state ?? latestData.state ?? latestData.payload?.state ?? null, secretValues),
      metadata: redactSecrets(metadata ?? latestData.payload ?? latestData.metadata ?? {}, secretValues),
      updatedAt: now()
    });
  }

  return recovered;
}
