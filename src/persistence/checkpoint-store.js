import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const CHECKPOINT_VERSION = 1;

function canonicalJson(value) {
  return JSON.stringify(value);
}

function digestFor(payload) {
  return crypto.createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

async function flushDirectory(directory) {
  try {
    const handle = await fs.open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (!(["EISDIR", "EINVAL", "ENOTSUP", "EPERM"].includes(error?.code))) throw error;
  }
}

export function checkpointPayload(input) {
  return {
    checkpointVersion: CHECKPOINT_VERSION,
    runId: input.runId,
    lastEventSeq: input.lastEventSeq,
    lastEventId: input.lastEventId ?? null,
    lastEventHash: input.lastEventHash ?? null,
    state: input.state ?? null,
    metadata: input.metadata ?? {},
    updatedAt: input.updatedAt
  };
}

export function validateCheckpoint(record) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("CHECKPOINT_CORRUPT: checkpoint is not an object");
  }
  const { digest, ...payload } = record;
  if (record.checkpointVersion !== CHECKPOINT_VERSION || typeof digest !== "string") {
    throw new Error("CHECKPOINT_CORRUPT: checkpoint header is invalid");
  }
  if (digestFor(payload) !== digest) throw new Error("CHECKPOINT_CORRUPT: checkpoint digest mismatch");
  if (typeof payload.runId !== "string" || !Number.isInteger(payload.lastEventSeq) || payload.lastEventSeq < -1) {
    throw new Error("CHECKPOINT_CORRUPT: checkpoint sequence metadata is invalid");
  }
  return payload;
}

export class AtomicCheckpointStore {
  constructor(filePath, { crashPoint = process.env.NIGHTWATCH_CHECKPOINT_CRASH_POINT } = {}) {
    this.filePath = filePath;
    this.crashPoint = crashPoint;
  }

  async write(input) {
    const payload = checkpointPayload(input);
    const record = { ...payload, digest: digestFor(payload) };
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    const handle = await fs.open(temporaryPath, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (this.crashPoint === "after-temp-write") process.kill(process.pid, "SIGKILL");
    await fs.rename(temporaryPath, this.filePath);
    await flushDirectory(directory);
    return record;
  }

  async read() {
    try {
      const text = await fs.readFile(this.filePath, "utf8");
      return validateCheckpoint(JSON.parse(text));
    } catch (error) {
      if (error?.code === "ENOENT") return undefined;
      if (error instanceof SyntaxError) throw new Error("CHECKPOINT_CORRUPT: checkpoint JSON is incomplete");
      throw error;
    }
  }

  async incompleteTemporaryWrites() {
    const directory = path.dirname(this.filePath);
    const prefix = `${path.basename(this.filePath)}.tmp-`;
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
      if (error?.code === "ENOENT") return [];
      throw error;
    });
    return entries.filter((entry) => entry.isFile() && entry.name.startsWith(prefix)).map((entry) => path.join(directory, entry.name));
  }
}
