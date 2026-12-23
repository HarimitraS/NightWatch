import fs from "node:fs/promises";
import { runCommand } from "../scripts/nightwatch.mjs";

const [phase, configPath, runId] = process.argv.slice(2);
const finding = {
  key: "AaKUqFZ6v2QS2ug_YdG1",
  rule: "python:S6985",
  severity: "CRITICAL",
  file: "24_gan_generation/32_generate_remaining.py",
  line: 163
};

let verifyCalls = 0;
const services = {
  preflight: async () => ({ ok: true, head: "baseline" }),
  fetchFinding: async () => ({ outcome: "FINDING_SELECTED", finding, responseDigest: "b".repeat(64), paging: { total: 24, pages: 1 } }),
  ensureWorktree: async () => ({ path: "test-worktree", head: "baseline", disposition: "REUSED_EXISTING_WORKTREE" }),
  verifyPatch: async () => ({ state: verifyCalls++ > 0 ? "ALREADY_APPLIED" : "READY_TO_APPLY", file: finding.file, diffSha256: "patch-digest" }),
  investigate: async () => {
    if (phase === "kill") process.kill(process.pid, "SIGTERM");
    return { status: "READY", rule: finding.rule, file: finding.file, line: finding.line, summary: "safe", patch: "diff", validationPlan: "syntax" };
  },
  validateProposal: async () => ({ valid: true, diff: "patch" }),
  applyFix: async () => ({ applied: true, disposition: "TEST_ONLY" }),
  runChecks: async () => ({ passed: true, commands: ["test-only"] })
};

const result = await runCommand({
  command: phase === "resume" ? "resume" : "run",
  runId,
  configPath,
  approve: phase === "resume",
  approvalId: phase === "resume" ? "child-process-approval" : null,
  services
});
console.log(JSON.stringify(result));
