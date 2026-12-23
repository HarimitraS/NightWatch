
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);

test(
  "production entrypoint recovers after process termination without repeating completed stages",
  async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "nightwatch-entrypoint-")
    );

    try {
      const runId = "fresh-process-recovery";
      const configPath = path.join(directory, "config.json");

      const config = {
        repository: {
          path: "E:\\Corpus_Callosum",
          targetBranch: "main",
          baselineHead: "baseline",
          investigationWorktree: "test-worktree"
        },
        discovery: {
          validationCommands: []
        },
        sonarqube: {
          baseUrl: "https://sonarcloud.io",
          organization: "harimitras",
          projectKey: "HarimitraS_Corpus_Callosum",
          branch: "main",
          tokenEnvironmentVariable: "SONARQUBE_TOKEN",
          expectedFinding: {
            key: "AaKUqFZ6v2QS2ug_YdG1",
            rule: "python:S6985",
            file: "24_gan_generation/32_generate_remaining.py",
            line: 163
          }
        },
        patch: {
          file: "24_gan_generation/32_generate_remaining.py",
          diffSha256: "patch-digest"
        },
        persistence: {
          root: directory
        },
        runtime: {
          checkpointLoading: "NOT_YET_VERIFIED"
        }
      };

      await fs.writeFile(configPath, JSON.stringify(config), "utf8");

      const child = path.join(
        root,
        "test",
        "entrypoint-child.mjs"
      );

      // Phase 1: Start the workflow and terminate the child process.
      const killed = spawnSync(
        process.execPath,
        [child, "kill", configPath, runId],
        {
          cwd: root,
          encoding: "utf8"
        }
      );

      assert.notEqual(killed.status, 0);
      assert.equal(killed.error, undefined);

      // Verify that termination happened during Tirion investigation.
      const eventPath = path.join(
        directory,
        runId,
        "events.jsonl"
      );

      const interruptedEvents = (await fs.readFile(eventPath, "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));

      const interruptedTransitions = interruptedEvents
        .filter(
          (event) =>
            event.content?.data?.eventType === "workflow.transition"
        )
        .map((event) => event.content.data.payload?.to);

      assert.ok(
          interruptedTransitions.includes("TIRION_INVESTIGATION"),
        `Expected interruption during Tirion investigation. Actual transitions: ${interruptedTransitions.join(", ")}`
      );

      assert.equal(
        interruptedTransitions.includes("TIRION_INVESTIGATION_SUCCEEDED"),
        false
      );

      // Phase 2: Resume the same run in a fresh Node.js process.
      const resumed = spawnSync(
        process.execPath,
        [child, "resume", configPath, runId],
        {
          cwd: root,
          encoding: "utf8"
        }
      );

      assert.equal(resumed.status, 0, resumed.stderr);

      const result = JSON.parse(resumed.stdout);
      assert.equal(result.status, "success");

      // Verify the complete event history.
      const events = (await fs.readFile(eventPath, "utf8"))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));

      const transitions = events
        .filter(
          (event) =>
            event.content?.data?.eventType === "workflow.transition"
        )
        .map((event) => event.content.data.payload?.to);

      const count = (state) =>
        transitions.filter((value) => value === state).length;

      // Previously completed stages must not repeat.
      assert.equal(count("PREFLIGHT_SUCCEEDED"), 1);
      assert.equal(count("SONAR_FETCH_SUCCEEDED"), 1);

      // Remaining stages must complete exactly once.
      assert.equal(count("TIRION_INVESTIGATION_SUCCEEDED"), 1);
      assert.equal(count("FIX_APPLIED"), 1);
      assert.equal(count("REPORT_SUCCEEDED"), 1);

    } finally {
      await fs.rm(directory, {
        recursive: true,
        force: true
      });
    }
  }
);
