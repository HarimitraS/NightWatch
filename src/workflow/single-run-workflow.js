
export const WORKFLOW_STATES = Object.freeze([
  "START",
  "PREFLIGHT",
  "PREFLIGHT_SUCCEEDED",
  "PREFLIGHT_FAILED",
  "FETCH_SONAR_FINDINGS",
  "SONAR_FETCH_SUCCEEDED",
  "SONAR_FETCH_FAILED",
  "SELECT_ONE_FINDING",
  "FINDING_SELECTED",
  "NO_ACTION",
  "FINDING_SELECTION_FAILED",
  "CREATE_WORKTREE",
  "WORKTREE_CREATED",
  "WORKTREE_FAILED",
  "TIRION_INVESTIGATION",
  "TIRION_INVESTIGATION_SUCCEEDED",
  "TIRION_INVESTIGATION_FAILED",
  "VALIDATE_PROPOSAL",
  "PROPOSAL_VALIDATED",
  "PROPOSAL_VALIDATION_FAILED",
  "AWAITING_HUMAN_APPROVAL",
  "APPROVAL_GRANTED",
  "APPROVAL_DECLINED",
  "INCOMPLETE",
  "APPLY_FIX",
  "FIX_APPLIED",
  "FIX_APPLICATION_FAILED",
  "RUN_CONFIGURED_CHECKS",
  "CHECKS_SUCCEEDED",
  "CHECKS_FAILED",
  "REPORT_GENERATION",
  "REPORT_SUCCEEDED",
  "REPORT_FAILED"
]);

const transitionMap = {
  START: ["PREFLIGHT"],
  PREFLIGHT: ["PREFLIGHT_SUCCEEDED", "PREFLIGHT_FAILED"],
  PREFLIGHT_FAILED: ["REPORT_GENERATION"],
  PREFLIGHT_SUCCEEDED: ["FETCH_SONAR_FINDINGS"],
  FETCH_SONAR_FINDINGS: ["SONAR_FETCH_SUCCEEDED", "SONAR_FETCH_FAILED"],
  SONAR_FETCH_SUCCEEDED: ["SELECT_ONE_FINDING"],
  SONAR_FETCH_FAILED: ["REPORT_GENERATION"],
  SELECT_ONE_FINDING: ["FINDING_SELECTED", "NO_ACTION", "FINDING_SELECTION_FAILED"],
  FINDING_SELECTED: ["CREATE_WORKTREE"],
  NO_ACTION: ["REPORT_GENERATION"],
  FINDING_SELECTION_FAILED: ["REPORT_GENERATION"],
  CREATE_WORKTREE: ["WORKTREE_CREATED", "WORKTREE_FAILED"],
  WORKTREE_FAILED: ["REPORT_GENERATION"],
  WORKTREE_CREATED: ["TIRION_INVESTIGATION"],
  TIRION_INVESTIGATION: ["TIRION_INVESTIGATION_SUCCEEDED", "TIRION_INVESTIGATION_FAILED"],
  TIRION_INVESTIGATION_FAILED: ["REPORT_GENERATION"],
  TIRION_INVESTIGATION_SUCCEEDED: ["VALIDATE_PROPOSAL"],
  VALIDATE_PROPOSAL: ["PROPOSAL_VALIDATED", "PROPOSAL_VALIDATION_FAILED", "NO_ACTION"],
  PROPOSAL_VALIDATION_FAILED: ["REPORT_GENERATION"],
  PROPOSAL_VALIDATED: ["APPLY_FIX", "AWAITING_HUMAN_APPROVAL", "INCOMPLETE"],
  AWAITING_HUMAN_APPROVAL: ["APPROVAL_GRANTED", "APPROVAL_DECLINED", "INCOMPLETE"],
  APPROVAL_GRANTED: ["APPLY_FIX"],
  APPROVAL_DECLINED: ["INCOMPLETE"],
  INCOMPLETE: ["REPORT_GENERATION"],
  APPLY_FIX: ["FIX_APPLIED", "FIX_APPLICATION_FAILED"],
  FIX_APPLICATION_FAILED: ["REPORT_GENERATION"],
  FIX_APPLIED: ["RUN_CONFIGURED_CHECKS"],
  RUN_CONFIGURED_CHECKS: ["CHECKS_SUCCEEDED", "CHECKS_FAILED"],
  CHECKS_FAILED: ["REPORT_GENERATION"],
  CHECKS_SUCCEEDED: ["REPORT_GENERATION"],
  REPORT_GENERATION: ["REPORT_SUCCEEDED", "REPORT_FAILED"],
  REPORT_SUCCEEDED: [],
  REPORT_FAILED: []
};

const failureStateByStage = {
  PREFLIGHT: "PREFLIGHT_FAILED",
  FETCH_SONAR_FINDINGS: "SONAR_FETCH_FAILED",
  SELECT_ONE_FINDING: "FINDING_SELECTION_FAILED",
  CREATE_WORKTREE: "WORKTREE_FAILED",
  TIRION_INVESTIGATION: "TIRION_INVESTIGATION_FAILED",
  VALIDATE_PROPOSAL: "PROPOSAL_VALIDATION_FAILED",
  APPLY_FIX: "FIX_APPLICATION_FAILED",
  RUN_CONFIGURED_CHECKS: "CHECKS_FAILED"
};

const terminalStates = new Set(["REPORT_SUCCEEDED", "REPORT_FAILED"]);
const failureStates = new Set(Object.values(failureStateByStage));
const incompleteStates = new Set(["INCOMPLETE"]);
const incompleteOutcomeStates = new Set(["AWAITING_HUMAN_APPROVAL", "INCOMPLETE"]);

function assertState(state) {
  if (!WORKFLOW_STATES.includes(state)) {
    throw new Error(`INVALID_WORKFLOW_STATE: ${state}`);
  }
}

function assertRunId(runId) {
  if (typeof runId !== "string" || runId.length === 0) {
    throw new TypeError("runId is required");
  }
}

export class SingleRunWorkflow {
  constructor({
    runId,
    eventLog,
    checkpointStore,
    now = () => new Date().toISOString(),
    secretValues = [],
    initialState = "START",
    terminalState = null,
    outcome = "running",
    completedStates = [],
    failureReason = null,
    reportState = null,
    evidence = {}
  }) {
    assertRunId(runId);

    if (
      !eventLog ||
      typeof eventLog.append !== "function" ||
      typeof eventLog.list !== "function"
    ) {
      throw new TypeError("eventLog is required");
    }

    if (!checkpointStore || typeof checkpointStore.write !== "function") {
      throw new TypeError("checkpointStore is required");
    }

    assertState(initialState);

    this.runId = runId;
    this.eventLog = eventLog;
    this.checkpointStore = checkpointStore;
    this.now = now;
    this.secretValues = secretValues;
    this.state = initialState;
    this.terminalState = terminalState;
    this.outcome = outcome;
    this.completedStates = [...completedStates];
    this.failureReason = failureReason;
    this.reportState = reportState;
    this.evidence = { ...evidence };
  }

  get isTerminal() {
    return terminalStates.has(this.state);
  }

  snapshot() {
    return {
      runId: this.runId,
      state: this.state,
      terminalState: this.terminalState,
      outcome: this.outcome,
      completedStates: [...this.completedStates],
      failureReason: this.failureReason,
      reportState: this.reportState,
      evidence: { ...this.evidence }
    };
  }

  async transition(nextState, details = {}) {
    assertState(nextState);

    const allowed = transitionMap[this.state] ?? [];

    if (!allowed.includes(nextState)) {
      throw new Error(
        `INVALID_WORKFLOW_TRANSITION: ${this.state} -> ${nextState}`
      );
    }

    if (
      nextState === "APPLY_FIX" &&
      (
        details.approval?.approved !== true ||
        details.approval?.source !== "human"
      )
    ) {
      throw new Error(
        "HUMAN_APPROVAL_REQUIRED: APPLY_FIX requires explicit human approval"
      );
    }

    const fromState = this.state;

    const nextTerminalState =
      failureStates.has(nextState) ||
      nextState === "NO_ACTION" ||
      incompleteStates.has(nextState)
        ? nextState
        : nextState === "REPORT_SUCCEEDED" && this.terminalState === null
          ? "REPORT_SUCCEEDED"
          : this.terminalState;

    const nextOutcome = failureStates.has(nextState)
      ? "failure"
      : nextState === "NO_ACTION"
        ? "no_action"
        : incompleteOutcomeStates.has(nextState) ||
          this.terminalState === "INCOMPLETE"
          ? "incomplete"
          : this.terminalState === "NO_ACTION"
            ? "no_action"
            : failureStates.has(this.terminalState)
              ? "failure"
              : nextState === "APPROVAL_GRANTED"
                ? "running"
                : nextState === "REPORT_SUCCEEDED"
                  ? "success"
                  : this.outcome;

    const nextReportState =
      nextState === "REPORT_SUCCEEDED"
        ? "succeeded"
        : nextState === "REPORT_FAILED"
          ? "failed"
          : this.reportState;

    const nextFailureReason = details.reason ?? this.failureReason;

    const nextEvidence =
      details.evidence && typeof details.evidence === "object"
        ? { ...this.evidence, ...details.evidence }
        : { ...this.evidence };

    const nextCompletedStates = [...this.completedStates, nextState];

    const payload = {
      state: nextState,
      terminalState: nextTerminalState,
      outcome: nextOutcome,
      completedStates: nextCompletedStates,
      failureReason: nextFailureReason,
      reportState: nextReportState,
      evidence: nextEvidence,
      details
    };

    const event = this.eventLog.append(
      "workflow.transition",
      {
        from: fromState,
        to: nextState,
        state: nextState,
        terminalState: nextTerminalState,
        outcome: nextOutcome,
        completedStates: nextCompletedStates,
        failureReason: nextFailureReason,
        reportState: nextReportState,
        details
      },
      { runId: this.runId }
    );

    await this.checkpointStore.write({
      runId: this.runId,
      lastEventSeq: event.seq,
      lastEventId: event.id,
      lastEventHash: event.eventHash,
      state: nextState,
      metadata: payload,
      updatedAt: this.now()
    });

    this.state = nextState;
    this.terminalState = nextTerminalState;
    this.outcome = nextOutcome;
    this.completedStates = nextCompletedStates;
    this.failureReason = nextFailureReason;
    this.reportState = nextReportState;
    this.evidence = nextEvidence;

    return this.snapshot();
  }

  async start(details = {}) {
    return this.transition("PREFLIGHT", details);
  }

  async fail(reason, details = {}) {
    const failureState = failureStateByStage[this.state];

    if (failureState === undefined) {
      throw new Error(`INVALID_FAILURE_STAGE: ${this.state}`);
    }

    const failureDetails = { ...details, reason };

    await this.transition(failureState, failureDetails);
    return this.transition("REPORT_GENERATION", failureDetails);
  }

  async noAction(reason, details = {}) {
    if (
      !["SELECT_ONE_FINDING", "VALIDATE_PROPOSAL"].includes(this.state)
    ) {
      throw new Error(`INVALID_NO_ACTION_STAGE: ${this.state}`);
    }

    const noActionDetails = { ...details, reason };

    await this.transition("NO_ACTION", noActionDetails);
    return this.transition("REPORT_GENERATION", noActionDetails);
  }

  async requestHumanApproval(details = {}) {
    if (this.state !== "PROPOSAL_VALIDATED") {
      throw new Error(`INVALID_APPROVAL_STAGE: ${this.state}`);
    }

    return this.transition("AWAITING_HUMAN_APPROVAL", details);
  }

  async grantHumanApproval(approval) {
    if (this.state !== "AWAITING_HUMAN_APPROVAL") {
      throw new Error(`INVALID_APPROVAL_STAGE: ${this.state}`);
    }

    if (approval?.approved !== true) {
      throw new Error(
        "INVALID_HUMAN_APPROVAL: approval must be affirmative"
      );
    }

    return this.transition("APPROVAL_GRANTED", {
      approval,
      evidence: { approval }
    });
  }

  async declineHumanApproval(reason, details = {}) {
    if (this.state !== "AWAITING_HUMAN_APPROVAL") {
      throw new Error(`INVALID_APPROVAL_STAGE: ${this.state}`);
    }

    const approvalDetails = { ...details, reason };

    await this.transition("APPROVAL_DECLINED", approvalDetails);
    await this.transition("INCOMPLETE", approvalDetails);

    return this.transition("REPORT_GENERATION", approvalDetails);
  }

  async markIncomplete(reason, details = {}) {
    if (
      ![
        "PROPOSAL_VALIDATED",
        "AWAITING_HUMAN_APPROVAL",
        "APPROVAL_DECLINED"
      ].includes(this.state)
    ) {
      throw new Error(`INVALID_INCOMPLETE_STAGE: ${this.state}`);
    }

    const incompleteDetails = { ...details, reason };

    await this.transition("INCOMPLETE", incompleteDetails);
    return this.transition("REPORT_GENERATION", incompleteDetails);
  }

  async reportSucceeded(details = {}) {
    if (this.state !== "REPORT_GENERATION") {
      throw new Error(`INVALID_REPORT_SUCCESS_STAGE: ${this.state}`);
    }

    if (failureStates.has(this.terminalState)) {
      throw new Error(
        "INVALID_REPORT_SUCCESS_OUTCOME: failure must use REPORT_FAILED"
      );
    }

    return this.transition("REPORT_SUCCEEDED", details);
  }

  async reportFailed(reason, details = {}) {
    if (this.state !== "REPORT_GENERATION") {
      throw new Error(`INVALID_REPORT_FAILURE_STAGE: ${this.state}`);
    }

    return this.transition("REPORT_FAILED", {
      ...details,
      reason
    });
  }

  static async resume({
    runId,
    eventLog,
    checkpointStore,
    now = () => new Date().toISOString(),
    secretValues = []
  }) {
    assertRunId(runId);

    const events = eventLog.list();

    for (const event of events) {
      const eventRunId = event.content?.data?.runId;

      if (eventRunId !== undefined && eventRunId !== runId) {
        throw new Error(
          "RUN_ID_MISMATCH: event belongs to another run"
        );
      }
    }

    const { recoverPersistence } = await import(
      "../persistence/recovery.js"
    );

    await recoverPersistence({
      eventLog,
      checkpointStore,
      runId,
      now,
      secretValues
    });

    const checkpoint = await checkpointStore.read();
    const metadata = checkpoint?.metadata ?? {};
    const state = checkpoint?.state ?? "START";

    assertState(state);

    return new SingleRunWorkflow({
      runId,
      eventLog,
      checkpointStore,
      now,
      secretValues,
      initialState: state,
      terminalState:
        metadata.terminalState ??
        (
          failureStates.has(state) ||
          state === "NO_ACTION" ||
          incompleteStates.has(state)
            ? state
            : null
        ),
      outcome:
        metadata.outcome ??
        (
          failureStates.has(state)
            ? "failure"
            : state === "NO_ACTION"
              ? "no_action"
              : incompleteOutcomeStates.has(state)
                ? "incomplete"
                : "running"
        ),
      completedStates: metadata.completedStates ?? [state],
      failureReason: metadata.failureReason ?? null,
      reportState: metadata.reportState ?? null,
      evidence: metadata.evidence ?? {}
    });
  }
}

export function allowedTransitions(state) {
  assertState(state);
  return [...transitionMap[state]];
}
