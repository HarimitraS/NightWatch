import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableEventLog } from "../src/persistence/event-log.js";
import { AtomicCheckpointStore } from "../src/persistence/checkpoint-store.js";
import { SingleRunWorkflow, WORKFLOW_STATES, allowedTransitions } from "../src/workflow/single-run-workflow.js";

async function fixture(runId = "workflow-test-run") {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "nightwatch-workflow-"));
  return {
    directory,
    runId,
    eventLog: new DurableEventLog({ filePath: path.join(directory, "events.jsonl"), runId }),
    checkpointStore: new AtomicCheckpointStore(path.join(directory, "checkpoint.json"))
  };
}

async function clean(fixtureValue) {
  await fs.rm(fixtureValue.directory, { recursive: true, force: true });
}

async function reachReportGeneration(workflow) {
  await workflow.start();
  await workflow.transition("PREFLIGHT_SUCCEEDED");
  await workflow.transition("FETCH_SONAR_FINDINGS");
  await workflow.transition("SONAR_FETCH_SUCCEEDED");
  await workflow.transition("SELECT_ONE_FINDING");
  await workflow.transition("FINDING_SELECTED");
  await workflow.transition("CREATE_WORKTREE");
  await workflow.transition("WORKTREE_CREATED");
  await workflow.transition("TIRION_INVESTIGATION");
  await workflow.transition("TIRION_INVESTIGATION_SUCCEEDED");
  await workflow.transition("VALIDATE_PROPOSAL");
  await workflow.transition("PROPOSAL_VALIDATED");
  await workflow.transition("APPLY_FIX", { approval: { approved: true, source: "human", id: "test-approval" } });
  await workflow.transition("FIX_APPLIED");
  await workflow.transition("RUN_CONFIGURED_CHECKS");
  await workflow.transition("CHECKS_SUCCEEDED");
  await workflow.transition("REPORT_GENERATION");
}

test("the frozen workflow exposes the expected states and valid transition edges", () => {
  assert.equal(WORKFLOW_STATES.length, 33);
  assert.deepEqual(allowedTransitions("START"), ["PREFLIGHT"]);
  assert.deepEqual(allowedTransitions("REPORT_GENERATION"), ["REPORT_SUCCEEDED", "REPORT_FAILED"]);
  assert.deepEqual(allowedTransitions("REPORT_SUCCEEDED"), []);
  assert.throws(() => allowedTransitions("UNKNOWN"), /INVALID_WORKFLOW_STATE/);
});

test("a successful single run reaches a durable terminal success state", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await reachReportGeneration(workflow);
  const result = await workflow.reportSucceeded({ report: "not generated in Task 4" });
  assert.equal(result.state, "REPORT_SUCCEEDED");
  assert.equal(result.terminalState, "REPORT_SUCCEEDED");
  assert.equal(result.outcome, "success");
  assert.equal(result.reportState, "succeeded");
  const checkpoint = await fixtureValue.checkpointStore.read();
  assert.equal(checkpoint.state, "REPORT_SUCCEEDED");
  assert.equal(checkpoint.metadata.terminalState, "REPORT_SUCCEEDED");
  await clean(fixtureValue);
});

test("stage failure routes to report generation and preserves the failure state", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  const result = await workflow.fail("preflight rejected the repository", { code: "PREFLIGHT_REJECTED" });
  assert.equal(result.state, "REPORT_GENERATION");
  assert.equal(result.terminalState, "PREFLIGHT_FAILED");
  assert.equal(result.outcome, "failure");
  assert.equal(result.failureReason, "preflight rejected the repository");
  assert.deepEqual(workflow.completedStates.slice(-2), ["PREFLIGHT_FAILED", "REPORT_GENERATION"]);
  await clean(fixtureValue);
});

test("APPLY_FIX requires explicit human approval", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  await workflow.transition("PREFLIGHT_SUCCEEDED");
  await workflow.transition("FETCH_SONAR_FINDINGS");
  await workflow.transition("SONAR_FETCH_SUCCEEDED");
  await workflow.transition("SELECT_ONE_FINDING");
  await workflow.transition("FINDING_SELECTED");
  await workflow.transition("CREATE_WORKTREE");
  await workflow.transition("WORKTREE_CREATED");
  await workflow.transition("TIRION_INVESTIGATION");
  await workflow.transition("TIRION_INVESTIGATION_SUCCEEDED");
  await workflow.transition("VALIDATE_PROPOSAL");
  await workflow.transition("PROPOSAL_VALIDATED");
  await assert.rejects(() => workflow.transition("APPLY_FIX"), /HUMAN_APPROVAL_REQUIRED/);
  await clean(fixtureValue);
});

test("approval refusal persists an incomplete outcome", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  await workflow.transition("PREFLIGHT_SUCCEEDED");
  await workflow.transition("FETCH_SONAR_FINDINGS");
  await workflow.transition("SONAR_FETCH_SUCCEEDED");
  await workflow.transition("SELECT_ONE_FINDING");
  await workflow.transition("FINDING_SELECTED");
  await workflow.transition("CREATE_WORKTREE");
  await workflow.transition("WORKTREE_CREATED");
  await workflow.transition("TIRION_INVESTIGATION");
  await workflow.transition("TIRION_INVESTIGATION_SUCCEEDED");
  await workflow.transition("VALIDATE_PROPOSAL");
  await workflow.transition("PROPOSAL_VALIDATED");
  const result = await workflow.markIncomplete("human approval not supplied");
  assert.equal(result.state, "REPORT_GENERATION");
  assert.equal(result.terminalState, "INCOMPLETE");
  assert.equal(result.outcome, "incomplete");
  await workflow.reportSucceeded();
  assert.equal(workflow.outcome, "incomplete");
  await clean(fixtureValue);
});

test("report-generation failure is terminal and honest", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  await workflow.fail("Sonar fetch unavailable");
  const result = await workflow.reportFailed("report storage unavailable");
  assert.equal(result.state, "REPORT_FAILED");
  assert.equal(result.terminalState, "PREFLIGHT_FAILED");
  assert.equal(result.outcome, "failure");
  assert.equal(result.reportState, "failed");
  assert.equal(result.failureReason, "report storage unavailable");
  await clean(fixtureValue);
});

test("no eligible finding produces NO_ACTION and still routes to reporting", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  await workflow.transition("PREFLIGHT_SUCCEEDED");
  await workflow.transition("FETCH_SONAR_FINDINGS");
  await workflow.transition("SONAR_FETCH_SUCCEEDED");
  await workflow.transition("SELECT_ONE_FINDING");
  const result = await workflow.noAction("no eligible SonarQube finding");
  assert.equal(result.state, "REPORT_GENERATION");
  assert.equal(result.terminalState, "NO_ACTION");
  assert.equal(result.outcome, "no_action");
  await workflow.reportSucceeded();
  assert.equal(workflow.state, "REPORT_SUCCEEDED");
  assert.equal(workflow.terminalState, "NO_ACTION");
  await clean(fixtureValue);
});

test("restart resumes from the last durable checkpoint", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  await workflow.transition("PREFLIGHT_SUCCEEDED");
  await workflow.transition("FETCH_SONAR_FINDINGS");
  const resumed = await SingleRunWorkflow.resume(fixtureValue);
  assert.equal(resumed.state, "FETCH_SONAR_FINDINGS");
  assert.deepEqual(resumed.completedStates.slice(-3), ["PREFLIGHT", "PREFLIGHT_SUCCEEDED", "FETCH_SONAR_FINDINGS"]);
  const checkpoint = await fixtureValue.checkpointStore.read();
  assert.equal(checkpoint.state, "FETCH_SONAR_FINDINGS");
  await clean(fixtureValue);
});

test("restart recovery restores terminal metadata from a durable transition event", async () => {
  const fixtureValue = await fixture();
  fixtureValue.eventLog.append("workflow.transition", {
    state: "PREFLIGHT_FAILED",
    terminalState: "PREFLIGHT_FAILED",
    outcome: "failure",
    completedStates: ["PREFLIGHT", "PREFLIGHT_FAILED"],
    failureReason: "repository rejected"
  }, { runId: fixtureValue.runId });
  const resumed = await SingleRunWorkflow.resume(fixtureValue);
  assert.equal(resumed.state, "PREFLIGHT_FAILED");
  assert.equal(resumed.terminalState, "PREFLIGHT_FAILED");
  assert.equal(resumed.outcome, "failure");
  assert.equal(resumed.failureReason, "repository rejected");
  assert.deepEqual(resumed.completedStates, ["PREFLIGHT", "PREFLIGHT_FAILED"]);
  await clean(fixtureValue);
});

test("invalid transitions are rejected and do not append an event", async () => {
  const fixtureValue = await fixture();
  const workflow = new SingleRunWorkflow(fixtureValue);
  await assert.rejects(() => workflow.transition("CHECKS_SUCCEEDED"), /INVALID_WORKFLOW_TRANSITION/);
  assert.equal(fixtureValue.eventLog.list().length, 0);
  await workflow.start();
  await assert.rejects(() => workflow.transition("REPORT_SUCCEEDED"), /INVALID_WORKFLOW_TRANSITION/);
  assert.equal(workflow.state, "PREFLIGHT");
  await clean(fixtureValue);
});

test("run identity mismatch is rejected during resume", async () => {
  const fixtureValue = await fixture("run-a");
  const workflow = new SingleRunWorkflow(fixtureValue);
  await workflow.start();
  const mismatched = new SingleRunWorkflow({
    runId: "run-b",
    eventLog: new DurableEventLog({ filePath: path.join(fixtureValue.directory, "events.jsonl"), runId: "run-b" }),
    checkpointStore: fixtureValue.checkpointStore
  });
  await assert.rejects(() => SingleRunWorkflow.resume(mismatched), /RUN_ID_MISMATCH/);
  await clean(fixtureValue);
});
