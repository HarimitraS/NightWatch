
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildTirionInvocation,
  parseResult
} from "../src/adapters/tirion.js";

test("Windows Tirion invocation preserves headless flags", () => {
  const invocation = buildTirionInvocation({
    platform: "win32",
    executable: "tirion.cmd",
    args: [
      "--cd", "E:\\Corpus_Callosum-task6-investigation",
      "--prompt", "read only",
      "--format", "result-json",
      "--prompt-permission-mode", "fail-on-ask",
      "--timeout", "900"
    ]
  });

  assert.equal(invocation.file, process.env.ComSpec || "cmd.exe");
  assert.equal(invocation.shell, false);
  assert.deepEqual(invocation.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(invocation.targetExecutable, "tirion.cmd");
});

test("Windows adapter launches a real .cmd fixture and preserves arguments", {
  skip: process.platform !== "win32"
}, () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "nightwatch-cmd-fixture-")
  );

  try {
    const fixture = path.join(directory, "fixture.cmd");

    fs.writeFileSync(
      fixture,
      [
        "@echo off",
        "echo NIGHTWATCH_CMD_LAUNCH_OK",
        "echo ARG1=%~1",
        "echo ARG2=%~2",
        "exit /b 0",
        ""
      ].join("\r\n"),
      "ascii"
    );

    const invocation = buildTirionInvocation({
      platform: "win32",
      executable: fixture,
      args: ["hello world", "{\"type\":\"object\"}"]
    });

    const result = spawnSync(invocation.file, invocation.args, {
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true
    });

    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /NIGHTWATCH_CMD_LAUNCH_OK/);
    assert.match(result.stdout, /ARG1=hello world/);
    assert.match(result.stdout, /ARG2=\{"type":"object"\}/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("parses a valid READY investigation response", () => {
  const response = JSON.stringify({
    status: "READY",
    rule: "python:S6985",
    file: "24_gan_generation/32_generate_remaining.py",
    line: 163,
    summary: "Add safe checkpoint loading.",
    patch: "--- a/file.py\n+++ b/file.py",
    validationPlan: "Run Python syntax validation."
  });

  const result = parseResult(response);

  assert.equal(result.status, "READY");
  assert.equal(result.rule, "python:S6985");
  assert.equal(result.line, 163);
  assert.equal(typeof result.patch, "string");
});

test("rejects an invalid investigation response", () => {
  assert.throws(
    () => parseResult(
      '{"status":"READY","message":"test"}'
    ),
    /TIRION_INVESTIGATION_RESULT_JSON_INVALID_OR_MISSING/
  );
});
