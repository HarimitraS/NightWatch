import assert from "node:assert/strict";
import test from "node:test";
import { NightWatchOrchestrator, loadNightWatchConfig } from "../src/workflow/orchestrator.js";

test("production validation adapter compiles only the selected Python file and records command evidence", async () => {
  const config = loadNightWatchConfig();
  const orchestrator = new NightWatchOrchestrator({
    runId: "validation-adapter-test",
    eventLog: { append() { return { seq: 0, id: "id", eventHash: "hash" }; }, list() { return []; } },
    checkpointStore: { async write() {}, async read() {} },
    config
  });
  const result = await orchestrator.services.runChecks({
    config,
    worktree: { path: config.repository.investigationWorktree }
  });

  assert.equal(result.status, "COMPLETED");
  assert.equal(result.passed, true);
  assert.equal(result.commands.length, 1);
  assert.equal(result.commands[0].name, "python-syntax-selected-file");
  assert.equal(result.commands[0].exitCode, 0);
  assert.equal(result.commands[0].passed, true);
  assert.match(result.commands[0].stdout, /syntax_compile_ok=true/);
  assert.equal(result.commands[0].stderr, "");
});

test("orchestrator persists validation exit code and output in run evidence", async () => {
  const config = loadNightWatchConfig();
  let verificationCalls = 0;
  const finding = config.sonarqube.expectedFinding;
  const orchestrator = new NightWatchOrchestrator({
    runId: "validation-evidence-test",
    eventLog: { append() { return { seq: 0, id: "id", eventHash: "hash" }; }, list() { return []; } },
    checkpointStore: { async write() {}, async read() {} },
    config,
    services: {
      preflight: async () => ({ ok: true }),
      fetchFinding: async () => ({ outcome: "FINDING_SELECTED", finding, responseDigest: "c".repeat(64), paging: { total: 24, pages: 1 } }),
      ensureWorktree: async () => ({ path: config.repository.investigationWorktree, head: config.repository.baselineHead, disposition: "REUSED_EXISTING_WORKTREE" }),
      verifyPatch: async () => ({ state: verificationCalls++ > 0 ? "ALREADY_APPLIED" : "READY_TO_APPLY", file: finding.file, diffSha256: config.patch.diffSha256 }),
      investigate: async () => ({ status: "READY", rule: finding.rule, file: finding.file, line: finding.line, patch: "diff", summary: "safe", validationPlan: "syntax" }),
      validateProposal: async () => ({ valid: true }),
      applyFix: async () => ({ applied: true })
    }
  });

  await orchestrator.run();
  const completed = await orchestrator.resumeWithApproval({ approved: true, source: "human", id: "validation-approval" });
  const command = completed.snapshot.evidence.checks.commands[0];
  assert.equal(completed.status, "success");
  assert.equal(command.exitCode, 0);
  assert.equal(command.passed, true);
  assert.match(command.stdout, /syntax_compile_ok=true/);
});
