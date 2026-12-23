
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableEventLog } from "../src/persistence/event-log.js";
import { AtomicCheckpointStore } from "../src/persistence/checkpoint-store.js";
import {
  NightWatchOrchestrator,
  resumeNightWatchOrchestrator
} from "../src/workflow/orchestrator.js";

const finding = {
  key: "AaKUqFZ6v2QS2ug_YdG1",
  rule: "python:S6985",
  severity: "CRITICAL",
  file: "24_gan_generation/32_generate_remaining.py",
  line: 163
};

async function fixture() {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "nightwatch-orchestrator-")
  );
  const runId = "orchestrator-test-run";

  return {
    directory,
    runId,
    eventLog: new DurableEventLog({
      filePath: path.join(directory, "events.jsonl"),
      runId
    }),
    checkpointStore: new AtomicCheckpointStore(
      path.join(directory, "checkpoint.json")
    ),
    config: {
      repository: {
        path: "E:\\Corpus_Callosum",
        targetBranch: "main",
        baselineHead: "baseline-head",
        investigationWorktree: "E:\\Corpus_Callosum-task6-investigation"
      },
      sonarqube: {
        baseUrl: "https://sonarcloud.io",
        organization: "harimitras",
        projectKey: "HarimitraS_Corpus_Callosum",
        branch: "main",
        tokenEnvironmentVariable: "SONARQUBE_TOKEN",
        expectedFinding: finding
      },
      discovery: { validationCommands: [] },
      patch: { file: finding.file, diffSha256: "patch-digest" },
      runtime: { checkpointLoading: "NOT_YET_VERIFIED" }
    }
  };
}

function services(calls) {
  return {
    preflight: async () => {
      calls.push("preflight");
      return {
        ok: true,
        head: "original-head",
        workingTree: "clean"
      };
    },

    fetchFinding: async () => {
      calls.push("fetchFinding");
      return {
        outcome: "FINDING_SELECTED",
        finding,
        responseDigest: "a".repeat(64),
        paging: { total: 24, pages: 1 }
      };
    },

    ensureWorktree: async () => {
      calls.push("ensureWorktree");
      return {
        path: "E:\\Corpus_Callosum-task6-investigation",
        head: "worktree-head",
        disposition: "REUSED_EXISTING_WORKTREE"
      };
    },

    verifyPatch: async () => {
      const applied = calls.some((call) => call === "applyFix:human");
      calls.push(`verifyPatch:${applied ? "after" : "before"}`);

      return {
        state: applied ? "ALREADY_APPLIED" : "READY_TO_APPLY",
        file: finding.file,
        diffSha256: "patch-digest"
      };
    },

    investigate: async () => {
      calls.push("investigate");
      return {
        proposal: "weights_only",
        file: finding.file,
        line: finding.line
      };
    },

    validateProposal: async () => {
      calls.push("validateProposal");
      return {
        valid: true,
        diff: "weights_only=True"
      };
    },

    applyFix: async ({ approval }) => {
      calls.push(`applyFix:${approval.source}`);
      return {
        applied: true,
        diff: "weights_only=True"
      };
    },

    runChecks: async () => {
      calls.push("runChecks");
      return {
        passed: true,
        commands: ["git diff --check", "python syntax compile"]
      };
    }
  };
}

async function clean(value) {
  await fs.rm(value.directory, {
    recursive: true,
    force: true
  });
}

test("Omega orchestration pauses for approval, persists evidence, and resumes after restart", async () => {
  const value = await fixture();
  const calls = [];

  const first = new NightWatchOrchestrator({
    ...value,
    services: services(calls)
  });

  const paused = await first.run();

  assert.equal(paused.status, "incomplete");
  assert.equal(paused.reason, "HUMAN_APPROVAL_REQUIRED");
  assert.equal(paused.snapshot.state, "AWAITING_HUMAN_APPROVAL");
  assert.equal(paused.snapshot.outcome, "incomplete");
  assert.deepEqual(paused.snapshot.evidence.selectedFinding, finding);
  assert.equal(
    paused.snapshot.evidence.runtimeCheckpointLoading,
    "NOT_YET_VERIFIED"
  );

  const checkpoint = await value.checkpointStore.read();

  assert.equal(checkpoint.state, "AWAITING_HUMAN_APPROVAL");
  assert.equal(checkpoint.metadata.outcome, "incomplete");
  assert.deepEqual(checkpoint.metadata.evidence.selectedFinding, finding);

  const resumed = await resumeNightWatchOrchestrator({
    ...value,
    services: services(calls)
  });

  const completed = await resumed.resumeWithApproval({
    approved: true,
    source: "human",
    id: "approval-1"
  });

  assert.equal(completed.status, "success");
  assert.equal(completed.snapshot.state, "REPORT_SUCCEEDED");
  assert.equal(completed.snapshot.terminalState, "REPORT_SUCCEEDED");
  assert.equal(completed.snapshot.evidence.approval.source, "human");

  assert.deepEqual(calls, [
    "preflight",
    "fetchFinding",
    "ensureWorktree",
    "investigate",
    "validateProposal",
    "verifyPatch:before",
    "applyFix:human",
    "verifyPatch:after",
    "runChecks"
  ]);

  await clean(value);
});

test("missing Tirion adapter produces truthful failure without applying a fix", async () => {
  const value = await fixture();
  const calls = [];

  const orchestrator = new NightWatchOrchestrator({
    ...value,
    services: {
      ...services(calls),
      investigate: async () => ({
        status: "NOT_CONFIGURED",
        reason: "TIRION_ADAPTER_NOT_CONFIGURED"
      })
    }
  });

  const result = await orchestrator.run();

  assert.equal(result.status, "failure");
  assert.equal(result.snapshot.state, "REPORT_FAILED");
  assert.equal(
    result.snapshot.terminalState,
    "TIRION_INVESTIGATION_FAILED"
  );
  assert.equal(result.snapshot.outcome, "failure");
  assert.equal(result.snapshot.reportState, "failed");

  const checkpoint = await value.checkpointStore.read();

  assert.equal(checkpoint.state, "REPORT_FAILED");
  assert.equal(
    checkpoint.metadata.terminalState,
    "TIRION_INVESTIGATION_FAILED"
  );
  assert.equal(checkpoint.metadata.reportState, "failed");

  const events = value.eventLog.list();
  const lastTransition = events.at(-1).content.data.payload;

  assert.equal(lastTransition.to, "REPORT_FAILED");
  assert.equal(lastTransition.outcome, "failure");
  assert.equal(calls.includes("applyFix:human"), false);

  await clean(value);
});

test("NOT_APPLICABLE produces NO_ACTION and a truthful successful report", async () => {
  const value = await fixture();
  const calls = [];

  const orchestrator = new NightWatchOrchestrator({
    ...value,
    services: {
      ...services(calls),
      investigate: async () => {
        calls.push("investigate");

        return {
          status: "NOT_APPLICABLE",
          rule: finding.rule,
          file: finding.file,
          line: finding.line,
          summary:
            "weights_only=True is already correctly specified in torch.load().",
          patch: "",
          validationPlan: "No changes needed."
        };
      }
    }
  });

  const result = await orchestrator.run();

  assert.equal(result.status, "no_action");
  assert.equal(result.snapshot.state, "REPORT_SUCCEEDED");
  assert.equal(result.snapshot.terminalState, "NO_ACTION");
  assert.equal(result.snapshot.outcome, "no_action");
  assert.equal(result.snapshot.reportState, "succeeded");

  assert.deepEqual(
    result.snapshot.evidence.noAction,
    {
      status: "NOT_APPLICABLE",
      rule: finding.rule,
      file: finding.file,
      line: finding.line,
      summary:
        "weights_only=True is already correctly specified in torch.load().",
      patch: "",
      validationPlan: "No changes needed."
    }
  );

  assert.equal(calls.includes("validateProposal"), false);
  assert.equal(calls.some((call) => call.startsWith("applyFix:")), false);
  assert.equal(calls.includes("runChecks"), false);

  const checkpoint = await value.checkpointStore.read();

  assert.equal(checkpoint.state, "REPORT_SUCCEEDED");
  assert.equal(checkpoint.metadata.terminalState, "NO_ACTION");
  assert.equal(checkpoint.metadata.outcome, "no_action");
  assert.equal(checkpoint.metadata.reportState, "succeeded");

  await clean(value);
});

test("approval rejection remains incomplete and never invokes applyFix", async () => {
  const value = await fixture();
  const calls = [];

  const orchestrator = new NightWatchOrchestrator({
    ...value,
    services: services(calls)
  });

  await orchestrator.run();

  const result = await orchestrator.resumeWithApproval({
    approved: false,
    source: "human",
    id: "approval-2"
  });

  assert.equal(result.status, "incomplete");
  assert.equal(result.snapshot.terminalState, "INCOMPLETE");
  assert.equal(result.snapshot.outcome, "incomplete");
  assert.equal(calls.includes("applyFix:human"), false);

  await clean(value);
});
