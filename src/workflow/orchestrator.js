
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import {
  createEventWorkflow,
  workflowEvent
} from "@future-agi/omega-core";

import { runPreflight } from "../preflight.js";
import { SonarQubeCloudClient } from "../sonarqube/client.js";
import { SingleRunWorkflow } from "./single-run-workflow.js";
import { runTirionInvestigation } from "../adapters/tirion.js";

const workspaceRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

const defaultConfigPath = path.join(
  workspaceRoot,
  "config",
  "nightwatch.config.json"
);

const stageEvent = workflowEvent({
  name: "nightwatch.stage"
});

const finishedEvent = workflowEvent({
  name: "nightwatch.finished"
});

function safeError(error) {
  const result = {
    name: error instanceof Error ? error.name : "Error",
    code: error?.code ?? null
  };

  if (error?.tirionProcess) {
    result.tirionProcess = error.tirionProcess;
  }

  return result;
}

function readConfig(configPath = defaultConfigPath) {
  return JSON.parse(fs.readFileSync(configPath, "utf8"));
}

function git(repositoryPath, args) {
  return execFileSync(
    "git",
    ["-C", repositoryPath, ...args],
    { encoding: "utf8" }
  ).trim();
}

function parseWorktrees(output) {
  return output
    .split(/\r?\n\r?\n/)
    .filter(Boolean)
    .map((record) => {
      const result = {};

      for (const line of record.split(/\r?\n/)) {
        const separator = line.indexOf(" ");

        if (separator > 0) {
          result[line.slice(0, separator)] =
            line.slice(separator + 1);
        }
      }

      return result;
    });
}

function expectedPatch(config) {
  const patch = config.patch ?? {};

  if (
    typeof patch.file !== "string" ||
    typeof patch.diffSha256 !== "string"
  ) {
    throw new Error(
      "PATCH_CONFIGURATION_ERROR: expected patch file and diffSha256 are required"
    );
  }

  return patch;
}

function diffEvidence(worktreePath, file) {
  const diff = execFileSync(
    "git",
    ["-C", worktreePath, "diff", "--", file],
    { encoding: "utf8" }
  );

  return {
    file,
    diffSha256: crypto
      .createHash("sha256")
      .update(diff, "utf8")
      .digest("hex"),
    diffPresent: diff.length > 0
  };
}

function verifyPatchState({ config, worktreePath }) {
  const patch = expectedPatch(config);

  const status = git(
    worktreePath,
    ["status", "--porcelain=v1", "--untracked-files=all"]
  );

  const evidence = diffEvidence(worktreePath, patch.file);

  const changedFiles = git(
    worktreePath,
    ["diff", "--name-only"]
  )
    .split(/\r?\n/)
    .filter(Boolean);

  if (
    changedFiles.some((file) => file !== patch.file) ||
    status
      .split(/\r?\n/)
      .some((line) => line && !line.endsWith(patch.file))
  ) {
    throw new Error("PATCH_STATE_UNEXPECTED_FILES");
  }

  const expectedDigest = String(patch.diffSha256)
    .trim()
    .toLowerCase();

  if (evidence.diffSha256.toLowerCase() === expectedDigest) {
    return {
      ...evidence,
      state: "ALREADY_APPLIED"
    };
  }

  if (!evidence.diffPresent && status === "") {
    return {
      ...evidence,
      state: "READY_TO_APPLY"
    };
  }

  throw new Error("PATCH_STATE_UNEXPECTED_DIFF");
}

function defaultWorktreeService({ config }) {
  const repositoryPath = path.resolve(config.repository.path);
  const worktreePath = path.resolve(
    config.repository.investigationWorktree
  );

  if (!fs.existsSync(worktreePath)) {
    throw new Error("WORKTREE_NOT_FOUND");
  }

  const originalRoot = path.resolve(
    git(repositoryPath, ["rev-parse", "--show-toplevel"])
  );

  const configuredRoot = path.resolve(repositoryPath);

  if (originalRoot !== configuredRoot) {
    throw new Error("ORIGINAL_REPOSITORY_IDENTITY_MISMATCH");
  }

  const originalHead = git(repositoryPath, ["rev-parse", "HEAD"]);

  if (originalHead !== config.repository.baselineHead) {
    throw new Error("ORIGINAL_BASELINE_HEAD_MISMATCH");
  }

  if (
    git(repositoryPath, ["branch", "--show-current"]) !==
    config.repository.targetBranch
  ) {
    throw new Error("ORIGINAL_BRANCH_MISMATCH");
  }

  if (
    git(
      repositoryPath,
      ["status", "--porcelain=v1", "--untracked-files=all"]
    ) !== ""
  ) {
    throw new Error("ORIGINAL_REPOSITORY_NOT_CLEAN");
  }

  const records = parseWorktrees(
    git(repositoryPath, ["worktree", "list", "--porcelain"])
  );

  const external = records.filter(
    (record) =>
      path.resolve(record.worktree ?? "") !== originalRoot
  );

  const matches = external.filter(
    (record) =>
      path.resolve(record.worktree ?? "") === worktreePath
  );

  if (external.length !== 1 || matches.length !== 1) {
    throw new Error("WORKTREE_CARDINALITY_MISMATCH");
  }

  if (
    git(worktreePath, ["rev-parse", "HEAD"]) !==
    config.repository.baselineHead
  ) {
    throw new Error("WORKTREE_BASELINE_HEAD_MISMATCH");
  }

  return {
    path: worktreePath,
    head: config.repository.baselineHead,
    originalHead,
    registeredWorktrees: records.length,
    disposition: "REUSED_EXISTING_WORKTREE",
    patch: verifyPatchState({ config, worktreePath })
  };
}

function defaultServices() {
  return {
    preflight: async () => runPreflight(),

    fetchFinding: async ({ config }) => {
      const client = new SonarQubeCloudClient({
        projectKey: config.sonarqube.projectKey,
        organization: config.sonarqube.organization,
        branch: config.sonarqube.branch,
        baseUrl: config.sonarqube.baseUrl,
        tokenEnvironmentVariable:
          config.sonarqube.tokenEnvironmentVariable
      });

      return client.findOneEligibleFinding();
    },

    ensureWorktree: async (context) =>
      defaultWorktreeService(context),

    verifyPatch: async ({ config, worktree }) =>
      verifyPatchState({
        config,
        worktreePath: worktree.path
      }),

    investigate: async ({ config, finding, worktree }) =>
      runTirionInvestigation({
        worktreePath: worktree.path,
        finding,
        timeoutSeconds: config.tirion?.timeoutSeconds ?? 900
      }),

    validateProposal: async ({
      config,
      finding,
      worktree,
      investigation
    }) =>
      validateProposal({
        config,
        finding,
        worktree,
        proposal: investigation
      }),

    applyFix: async ({ worktree, proposal }) =>
      applyProposal({ worktree, proposal }),

    runChecks: async ({ config, worktree }) =>
      runConfiguredValidation({ config, worktree })
  };
}

function validateProposal({
  config,
  worktree,
  finding,
  proposal
}) {
  if (
    proposal?.status !== "READY" ||
    proposal.rule !== finding.rule ||
    proposal.file !== finding.file ||
    proposal.line !== finding.line ||
    typeof proposal.patch !== "string" ||
    proposal.patch.trim() === ""
  ) {
    return {
      valid: false,
      reason: "TIRION_PROPOSAL_SHAPE_MISMATCH"
    };
  }

  const state = verifyPatchState({
    config,
    worktreePath: worktree.path
  });

  if (state.state === "ALREADY_APPLIED") {
    return {
      valid: true,
      disposition: "ALREADY_APPLIED",
      patch: state
    };
  }

  try {
    execFileSync(
      "git",
      [
        "-C",
        worktree.path,
        "apply",
        "--check",
        "--whitespace=error"
      ],
      {
        input: proposal.patch,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    return {
      valid: true,
      disposition: "READY_TO_APPLY",
      patch: state
    };
  } catch {
    return {
      valid: false,
      reason: "PROPOSAL_GIT_APPLY_CHECK_FAILED"
    };
  }
}

function applyProposal({ worktree, proposal }) {
  execFileSync(
    "git",
    ["-C", worktree.path, "apply", "--whitespace=error"],
    {
      input: proposal.patch,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    }
  );

  return {
    applied: true,
    disposition: "APPLIED_BY_GIT"
  };
}

function runConfiguredValidation({ config, worktree }) {
  const commands = config.discovery?.validationCommands;

  if (!Array.isArray(commands) || commands.length === 0) {
    return {
      status: "NOT_CONFIGURED",
      reason: "VALIDATION_COMMANDS_NOT_CONFIGURED",
      passed: false,
      commands: []
    };
  }

  const results = commands.map((command) => {
    const startedAt = Date.now();
    const name = command?.name ?? "unnamed-validation-command";
    const program = command?.program;
    const args = Array.isArray(command?.args) ? command.args : [];

    if (typeof program !== "string" || program.length === 0) {
      return {
        name,
        program: program ?? null,
        args,
        exitCode: null,
        stdout: "",
        stderr: "invalid program",
        passed: false,
        durationMs: Date.now() - startedAt
      };
    }

    try {
      const stdout = execFileSync(program, args, {
        cwd: worktree.path,
        encoding: "utf8",
        timeout: command.timeoutMs ?? 120000,
        stdio: ["ignore", "pipe", "pipe"]
      });

      return {
        name,
        program,
        args,
        exitCode: 0,
        stdout,
        stderr: "",
        passed: true,
        durationMs: Date.now() - startedAt
      };
    } catch (error) {
      return {
        name,
        program,
        args,
        exitCode: Number.isInteger(error.status)
          ? error.status
          : null,
        stdout:
          typeof error.stdout === "string" ? error.stdout : "",
        stderr:
          typeof error.stderr === "string"
            ? error.stderr
            : (error.message ?? "validation command failed"),
        passed: false,
        durationMs: Date.now() - startedAt
      };
    }
  });

  return {
    status: "COMPLETED",
    passed: results.every((result) => result.passed),
    commands: results
  };
}

function expectedFindingMatches(expected, actual) {
  if (!expected) return true;

  return (
    expected.key === actual?.key &&
    expected.rule === actual?.rule &&
    expected.file === actual?.file &&
    expected.line === actual?.line
  );
}

function nextStageFor(state) {
  if (state === "START") return "START";
  if (state === "AWAITING_HUMAN_APPROVAL") return state;
  if (state === "APPROVAL_GRANTED") return "APPLY_FIX";
  if (state === "REPORT_GENERATION") return state;

  return state;
}

export class NightWatchOrchestrator {
  constructor({
    runId,
    eventLog,
    checkpointStore,
    config = readConfig(),
    services = {},
    now,
    secretValues = [],
    workflow = null
  } = {}) {
    this.config = config;
    this.services = {
      ...defaultServices(),
      ...services
    };

    this.workflow =
      workflow ??
      new SingleRunWorkflow({
        runId,
        eventLog,
        checkpointStore,
        now,
        secretValues
      });
  }

  get snapshot() {
    return this.workflow.snapshot();
  }

  async run() {
    if (this.workflow.isTerminal) {
      return {
        status: this.workflow.outcome,
        snapshot: this.snapshot
      };
    }

    if (this.workflow.state === "AWAITING_HUMAN_APPROVAL") {
      return {
        status: "incomplete",
        reason: "HUMAN_APPROVAL_REQUIRED",
        snapshot: this.snapshot
      };
    }

    const omega = createEventWorkflow({
      name: "nightwatch-single-run"
    });

    omega.handle([stageEvent], async (_context, event) => {
      const result = await this.executeStage(event.data.stage);

      return result.done
        ? finishedEvent.with(result)
        : stageEvent.with({ stage: result.nextStage });
    });

    const result = await omega.run(
      stageEvent.with({
        stage: nextStageFor(this.workflow.state)
      }),
      { until: finishedEvent }
    );

    return result.data;
  }

  async resumeWithApproval(approval) {
    if (this.workflow.state !== "AWAITING_HUMAN_APPROVAL") {
      throw new Error(
        `INVALID_APPROVAL_RESUME_STATE: ${this.workflow.state}`
      );
    }

    if (
      approval?.approved !== true ||
      approval?.source !== "human"
    ) {
      await this.workflow.declineHumanApproval(
        "human approval declined",
        {
          approval: {
            approved: false,
            source: approval?.source ?? "unknown",
            id: approval?.id ?? null
          }
        }
      );

      await this.workflow.reportSucceeded({
        report: "incomplete"
      });

      return {
        status: "incomplete",
        snapshot: this.snapshot
      };
    }

    await this.workflow.grantHumanApproval({
      approved: true,
      source: "human",
      id: approval.id ?? null
    });

    return this.run();
  }

  async executeStage(stage) {
    try {
      if (stage !== "START" && this.workflow.state !== stage) {
        const transitionDetails =
          stage === "APPLY_FIX"
            ? { approval: this.workflow.evidence.approval }
            : {};

        await this.workflow.transition(
          stage,
          transitionDetails
        );
      }

      switch (stage) {
        case "START":
          await this.workflow.start({
            evidence: {
              runtimeCheckpointLoading:
                this.config.runtime?.checkpointLoading ??
                "NOT_YET_VERIFIED"
            }
          });

          return { nextStage: "PREFLIGHT" };

        case "PREFLIGHT": {
          const result = await this.services.preflight({
            config: this.config,
            snapshot: this.snapshot
          });

          if (!result?.ok) {
            throw new Error("PREFLIGHT_FAILED");
          }

          await this.workflow.transition(
            "PREFLIGHT_SUCCEEDED",
            {
              evidence: { preflight: result }
            }
          );

          return { nextStage: "FETCH_SONAR_FINDINGS" };
        }

        case "FETCH_SONAR_FINDINGS": {
          const result = await this.services.fetchFinding({
            config: this.config,
            snapshot: this.snapshot
          });

          await this.workflow.transition(
            "SONAR_FETCH_SUCCEEDED",
            {
              evidence: { sonar: result }
            }
          );

          return { nextStage: "SELECT_ONE_FINDING" };
        }

        case "SELECT_ONE_FINDING": {
          const finding =
            this.workflow.evidence.sonar?.finding ?? null;

          if (!finding) {
            await this.workflow.noAction(
              "no eligible SonarQube finding",
              {
                evidence: { selection: "NO_ACTION" }
              }
            );

            await this.workflow.reportSucceeded({
              report: "no_action"
            });

            return {
              done: true,
              status: "no_action",
              snapshot: this.snapshot
            };
          }

          if (
            !expectedFindingMatches(
              this.config.sonarqube.expectedFinding,
              finding
            )
          ) {
            throw new Error("EXPECTED_FINDING_MISMATCH");
          }

          await this.workflow.transition(
            "FINDING_SELECTED",
            {
              evidence: { selectedFinding: finding }
            }
          );

          return { nextStage: "CREATE_WORKTREE" };
        }

        case "CREATE_WORKTREE": {
          const result = await this.services.ensureWorktree({
            config: this.config,
            finding: this.workflow.evidence.selectedFinding,
            snapshot: this.snapshot
          });

          await this.workflow.transition(
            "WORKTREE_CREATED",
            {
              evidence: { worktree: result }
            }
          );

          return { nextStage: "TIRION_INVESTIGATION" };
        }

        case "TIRION_INVESTIGATION": {
          const result = await this.services.investigate({
            config: this.config,
            finding: this.workflow.evidence.selectedFinding,
            worktree: this.workflow.evidence.worktree,
            snapshot: this.snapshot
          });

          if (result?.status === "NOT_CONFIGURED") {
            throw new Error(result.reason);
          }

          await this.workflow.transition(
            "TIRION_INVESTIGATION_SUCCEEDED",
            {
              evidence: { tirionInvestigation: result }
            }
          );

          return { nextStage: "VALIDATE_PROPOSAL" };
        }

        case "VALIDATE_PROPOSAL": {
          const investigation =
            this.workflow.evidence.tirionInvestigation;

          const finding =
            this.workflow.evidence.selectedFinding;

          if (investigation?.status === "NOT_APPLICABLE") {
            if (
              investigation.rule !== finding.rule ||
              investigation.file !== finding.file ||
              investigation.line !== finding.line ||
              investigation.patch !== ""
            ) {
              throw new Error(
                "TIRION_NO_ACTION_SHAPE_MISMATCH"
              );
            }

            await this.workflow.noAction(
              "TIRION_FOUND_NO_JUSTIFIED_CHANGE",
              {
                evidence: {
                  noAction: investigation
                }
              }
            );

            await this.workflow.reportSucceeded({
              report: "no_action"
            });

            return {
              done: true,
              status: "no_action",
              snapshot: this.snapshot
            };
          }

          const result =
            await this.services.validateProposal({
              config: this.config,
              finding,
              investigation,
              snapshot: this.snapshot
            });

          if (
            result?.status === "NOT_CONFIGURED" ||
            result?.valid !== true
          ) {
            throw new Error(
              result?.reason ?? "PROPOSAL_VALIDATION_FAILED"
            );
          }

          await this.workflow.transition(
            "PROPOSAL_VALIDATED",
            {
              evidence: { proposalValidation: result }
            }
          );

          await this.workflow.requestHumanApproval({
            evidence: {
              approval: "PENDING_HUMAN_APPROVAL"
            }
          });

          return {
            done: true,
            status: "incomplete",
            reason: "HUMAN_APPROVAL_REQUIRED",
            snapshot: this.snapshot
          };
        }

        case "APPLY_FIX": {
          const patchState =
            await this.services.verifyPatch({
              config: this.config,
              worktree: this.workflow.evidence.worktree,
              proposal: this.workflow.evidence.tirionInvestigation,
              snapshot: this.snapshot
            });

          const result =
            patchState.state === "ALREADY_APPLIED"
              ? {
                  applied: false,
                  disposition: "ALREADY_APPLIED",
                  patch: patchState
                }
              : await this.services.applyFix({
                  config: this.config,
                  finding: this.workflow.evidence.selectedFinding,
                  worktree: this.workflow.evidence.worktree,
                  proposal: this.workflow.evidence.tirionInvestigation,
                  approval: this.workflow.evidence.approval,
                  snapshot: this.snapshot
                });

          if (
            result?.status === "NOT_CONFIGURED" ||
            (
              result?.applied !== true &&
              result?.disposition !== "ALREADY_APPLIED"
            )
          ) {
            throw new Error(
              result?.reason ?? "PATCH_APPLICATION_FAILED"
            );
          }

          const afterPatch =
            await this.services.verifyPatch({
              config: this.config,
              worktree: this.workflow.evidence.worktree,
              proposal: this.workflow.evidence.tirionInvestigation,
              snapshot: this.snapshot
            });

          if (afterPatch.state !== "ALREADY_APPLIED") {
            throw new Error(
              "PATCH_NOT_VERIFIED_AFTER_APPLICATION"
            );
          }

          await this.workflow.transition(
            "FIX_APPLIED",
            {
              evidence: {
                fix: {
                  ...result,
                  patch: afterPatch
                }
              },
              approval: this.workflow.evidence.approval
            }
          );

          return { nextStage: "RUN_CONFIGURED_CHECKS" };
        }

        case "RUN_CONFIGURED_CHECKS": {
          const result = await this.services.runChecks({
            config: this.config,
            finding: this.workflow.evidence.selectedFinding,
            worktree: this.workflow.evidence.worktree,
            snapshot: this.snapshot
          });

          if (
            result?.status === "NOT_CONFIGURED" ||
            result?.passed !== true
          ) {
            const reason =
              result?.reason ?? "CHECKS_FAILED";

            await this.workflow.transition(
              "CHECKS_FAILED",
              {
                reason,
                evidence: { checks: result }
              }
            );

            await this.workflow.transition(
              "REPORT_GENERATION",
              {
                reason,
                evidence: { checks: result }
              }
            );

            await this.workflow.reportFailed(
              reason,
              { report: "failure" }
            );

            return {
              done: true,
              status: "failure",
              snapshot: this.snapshot
            };
          }

          await this.workflow.transition(
            "CHECKS_SUCCEEDED",
            {
              evidence: { checks: result }
            }
          );

          return { nextStage: "REPORT_GENERATION" };
        }

        case "REPORT_GENERATION":
          await this.workflow.reportSucceeded({
            report: "success"
          });

          return {
            done: true,
            status: this.workflow.outcome,
            snapshot: this.snapshot
          };

        default:
          throw new Error(`UNSUPPORTED_STAGE: ${stage}`);
      }
    } catch (error) {
      const reason = error?.message ?? "stage failed";

      await this.workflow.fail(reason, {
        error: safeError(error)
      });

      await this.workflow.reportFailed(reason, {
        report: "failure"
      });

      return {
        done: true,
        status: "failure",
        snapshot: this.snapshot
      };
    }
  }
}

export async function resumeNightWatchOrchestrator({
  runId,
  eventLog,
  checkpointStore,
  config = readConfig(),
  services = {},
  now,
  secretValues = []
} = {}) {
  const workflow = await SingleRunWorkflow.resume({
    runId,
    eventLog,
    checkpointStore,
    now,
    secretValues
  });

  return new NightWatchOrchestrator({
    runId,
    eventLog,
    checkpointStore,
    config,
    services,
    now,
    secretValues,
    workflow
  });
}

export { readConfig as loadNightWatchConfig };
