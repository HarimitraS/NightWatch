import { createMemoryEventLog } from "@future-agi/omega-memory/event-log";

const SECRET_KEY = /(token|secret|password|authorization|credential|private[_-]?key|api[_-]?key)/i;
const SECRET_TEXT = /(?:bearer\s+\S+|token\s*[:=]\s*\S+|secret\s*[:=]\s*\S+|password\s*[:=]\s*\S+|api[_-]?key\s*[:=]\s*\S+)/gi;

function redactString(value, secretValues) {
  let redacted = value;
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length > 0) {
      redacted = redacted.split(secret).join("[REDACTED]");
    }
  }
  return redacted.replace(SECRET_TEXT, "$1[REDACTED]");
}

export function redactSecrets(value, secretValues = []) {
  if (typeof value === "string") return redactString(value, secretValues);
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secretValues));
  if (value === null || typeof value !== "object") return value;

  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = SECRET_KEY.test(key) ? "[REDACTED]" : redactSecrets(item, secretValues);
  }
  return output;
}

export class DurableEventLog {
  constructor({ filePath, runId, now = () => new Date().toISOString(), secretValues = [] }) {
    if (typeof filePath !== "string" || filePath.length === 0) throw new TypeError("filePath is required");
    if (typeof runId !== "string" || runId.length === 0) throw new TypeError("runId is required");
    this.runId = runId;
    this.now = now;
    this.secretValues = secretValues.filter((value) => typeof value === "string" && value.length > 0);
    this.log = createMemoryEventLog({
      filePath,
      fsync: true,
      strictLoad: true,
      anchor: true,
      verifyOnLoad: true,
      vectorCache: false,
      now
    });
  }

  append(type, payload = {}, metadata = {}) {
    if (typeof type !== "string" || type.length === 0) throw new TypeError("event type is required");
    const event = this.log.append({
      kind: "observe",
      scope: { id: this.runId, scope: "process", sessionId: this.runId },
      producer: { id: "nightwatch", source: "runtime", name: "NightWatch" },
      recordedAt: this.now(),
      content: {
        data: redactSecrets({
          runId: this.runId,
          eventType: type,
          payload,
          metadata
        }, this.secretValues)
      }
    });
    return event;
  }

  list() {
    return this.log.list();
  }

  loadReport() {
    return this.log.loadReport();
  }

  verify() {
    return this.log.verifyChain();
  }

  close() {
    this.log.close?.();
  }
}
