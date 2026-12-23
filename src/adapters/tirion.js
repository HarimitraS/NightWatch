
import { execFileSync, spawnSync } from "node:child_process";

function tirionExecutable() {
  if (process.platform !== "win32") {
    return "tirion";
  }

  try {
    const resolved = execFileSync(
      "where.exe",
      ["tirion"],
      { encoding: "utf8" }
    )
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find(Boolean);

    return resolved ?? "tirion.exe";
  } catch {
    return "tirion.exe";
  }
}

export function buildTirionInvocation({
  platform = process.platform,
  executable = tirionExecutable(),
  args,
  comSpec = process.env.ComSpec || "cmd.exe"
}) {
  if (platform !== "win32") {
    return {
      file: executable,
      args,
      shell: false
    };
  }

  const payload = Buffer.from(
    JSON.stringify({ executable, args }),
    "utf8"
  ).toString("base64");

  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}'))`,
    "$data = ConvertFrom-Json -InputObject $payload",
    "$invokeArgs = @($data.args)",
    "& $data.executable @invokeArgs",
    "exit $LASTEXITCODE"
  ].join("; ");

  const encodedScript = Buffer.from(
    script,
    "utf16le"
  ).toString("base64");

  const command =
    `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encodedScript}`;

  return {
    file: comSpec,
    args: ["/d", "/s", "/c", command],
    shell: false,
    targetExecutable: executable
  };
}

function redactProcessText(value) {
  return String(value ?? "")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [REDACTED]")
    .replace(
      /(token|secret|password|authorization)\s*[:=]\s*[^\s]+/gi,
      "$1=[REDACTED]"
    );
}

function processEvidence(invocation, result) {
  return {
    command: invocation.file,
    args: invocation.args,
    shell: invocation.shell,
    exitCode: Number.isInteger(result.status)
      ? result.status
      : null,
    stdout: redactProcessText(result.stdout),
    stderr: redactProcessText(result.stderr),
    errorCode: result.error?.code ?? null
  };
}

const requiredFields = [
  "status",
  "rule",
  "file",
  "line",
  "summary",
  "patch",
  "validationPlan"
];

function isInvestigation(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    requiredFields.every(
      (field) => value[field] !== undefined
    )
  );
}

function findInvestigation(value, depth = 0) {
  if (depth > 8 || value == null) {
    return null;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();

    try {
      const parsed = JSON.parse(trimmed);
      const found = findInvestigation(parsed, depth + 1);

      if (found) return found;
    } catch {
      // Try extracting JSON from surrounding CLI text.
    }

    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");

    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(
          trimmed.slice(start, end + 1)
        );

        const found = findInvestigation(parsed, depth + 1);

        if (found) return found;
      } catch {
        // Not a usable JSON object.
      }
    }

    return null;
  }

  if (typeof value !== "object") {
    return null;
  }

  if (isInvestigation(value)) {
    return value;
  }

  for (const key of [
    "structured_output",
    "result",
    "answer",
    "output",
    "content",
    "message"
  ]) {
    if (value[key] !== undefined) {
      const found = findInvestigation(
        value[key],
        depth + 1
      );

      if (found) return found;
    }
  }

  for (const item of Object.values(value)) {
    const found = findInvestigation(item, depth + 1);

    if (found) return found;
  }

  return null;
}

export function parseResult(stdout) {
  let parsedOutput;

  try {
    parsedOutput = JSON.parse(stdout);
  } catch {
    parsedOutput = stdout;
  }

  const structured = findInvestigation(parsedOutput);

  if (!structured) {
    throw new Error(
      "TIRION_INVESTIGATION_RESULT_JSON_INVALID_OR_MISSING"
    );
  }

  const line = Number.parseInt(structured.line, 10);

  if (!Number.isInteger(line) || line < 1) {
    throw new Error(
      "TIRION_INVESTIGATION_INVALID_LINE"
    );
  }

  const status = String(structured.status).toUpperCase();

  if (!["READY", "NOT_APPLICABLE"].includes(status)) {
    throw new Error(
      "TIRION_INVESTIGATION_INVALID_STATUS"
    );
  }

  return {
    ...structured,
    status,
    line
  };
}

export function runTirionInvestigation({
  worktreePath,
  finding,
  timeoutSeconds = 900
}) {
  const prompt = [
    "Perform a read-only security investigation.",
    "Do not edit files, create worktrees, change issue status, commit, push, or merge.",
    "Do not execute shell commands, npm commands, or tests.",
    "Inspect the affected source code and relevant checkpoint creation/loading compatibility using read-only inspection.",
    `Investigate rule ${finding.rule} at ${finding.file}:${finding.line}.`,
    "Propose one minimal patch only if justified by the inspected code.",
    "Return exactly one JSON object and no surrounding Markdown.",
    "The JSON object must contain exactly these fields: status, rule, file, line, summary, patch, validationPlan.",
    "Use READY when a justified minimal patch can be proposed.",
    "Use NOT_APPLICABLE when no justified patch is needed.",
    "Return line as a number.",
    "The patch field must contain a unified diff proposal, not an applied change.",
    "Do not modify any repository files."
  ].join(" ");

  const args = [
    "--build-provider-profile",
    "google",
    "--build-base-model",
    "gemini-3.5-flash-lite",
    "--no-memory-auto-save",
    "--cd",
    worktreePath,
    "--prompt",
    prompt,
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(timeoutSeconds)
  ];

  const invocation = buildTirionInvocation({ args });

  const result = spawnSync(
    invocation.file,
    invocation.args,
    {
      shell: invocation.shell,
      cwd: worktreePath,
      encoding: "utf8",
      timeout: timeoutSeconds * 1000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024
    }
  );

  const evidence = processEvidence(invocation, result);

  if (result.error) {
    const error = new Error(result.error.message);

    error.code =
      result.error.code ??
      "TIRION_INVESTIGATION_PROCESS_FAILED";

    error.tirionProcess = evidence;

    throw error;
  }

  let parsed;

  try {
    parsed = parseResult(result.stdout);
  } catch (error) {
    error.tirionProcess = evidence;
    throw error;
  }

  return {
    ...parsed,
    tirionProcess: evidence
  };
}
