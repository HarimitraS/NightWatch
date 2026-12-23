import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const expectedCli = {
  name: "@future-agi/omega",
  version: "1.7.0",
  minNode: "22.18.0"
};

const failures = [];
const checks = [];

function record(name, passed, details) {
  checks.push({ name, passed, details });
  if (!passed) failures.push({ name, details });
}

function versionTuple(version) {
  return version.split(".").map((part) => Number.parseInt(part, 10));
}

function versionAtLeast(actual, minimum) {
  const a = versionTuple(actual);
  const b = versionTuple(minimum);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return true;
}

function readCliPackage() {
  const appData = process.env.APPDATA;
  if (!appData) throw new Error("APPDATA is not available");
  const root = path.join(appData, "npm", "node_modules", "@future-agi", "omega");
  const packagePath = path.join(root, "package.json");
  if (!fs.existsSync(packagePath)) throw new Error(`Omega package not found at ${packagePath}`);
  return {
    root,
    packagePath,
    packageJson: JSON.parse(fs.readFileSync(packagePath, "utf8"))
  };
}

function runOmega(args) {
  return execFileSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "omega.cmd", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

const runtimeVersion = process.versions.node;
record(
  "Node.js version",
  versionAtLeast(runtimeVersion, expectedCli.minNode),
  { actual: runtimeVersion, required: `>=${expectedCli.minNode}` }
);

try {
  const installed = readCliPackage();
  const pkg = installed.packageJson;

  record(
    "Installed Omega CLI package",
    pkg.name === expectedCli.name && pkg.version === expectedCli.version,
    { name: pkg.name, version: pkg.version, expected: expectedCli }
  );

  record(
    "Omega CLI package public exports",
    pkg.exports === undefined,
    {
      exports: pkg.exports ?? null,
      note: "The installed CLI package exposes a binary, not an application module export map."
    }
  );

  const omegaModule = await import(pathToFileURL(path.join(installed.root, "omega.mjs")).href);
  const internalExports = Object.keys(omegaModule).sort();
  record(
    "Installed omega.mjs loads on Node.js 22",
    internalExports.includes("main") && internalExports.includes("createProvider"),
    { verifiedInternalExports: internalExports }
  );

  const versionOutput = runOmega(["--version"]).trim();
  const workflowHelp = runOmega(["workflow", "run", "--help"]);
  const resumeHelp = runOmega(["workflow", "resume", "--help"]);
  const evidenceHelp = runOmega(["workflow", "evidence", "--help"]);
  const memoryHelp = runOmega(["memory", "status", "--help"]);

  record("Omega CLI version command", versionOutput.includes(expectedCli.version), { output: versionOutput });
  record("Workflow execution command", workflowHelp.includes("omega workflow run"), {
    supportsRunStore: workflowHelp.includes("--run-store"),
    supportsJson: workflowHelp.includes("--json")
  });
  record("Workflow recovery command", resumeHelp.includes("omega workflow resume"), {
    supportsCheckpointSelection: resumeHelp.includes("--checkpoint"),
    supportsGraphGuard: resumeHelp.includes("--allow-graph-change"),
    supportsFingerprintOverride: resumeHelp.includes("--allow-unfingerprinted-checkpoint")
  });
  record("Workflow evidence command", evidenceHelp.includes("omega workflow evidence"), { available: true });
  record("Memory status command", memoryHelp.includes("omega memory status"), { available: true });

  console.log(JSON.stringify({
    node: runtimeVersion,
    installedCli: { name: pkg.name, version: pkg.version, path: installed.packagePath },
    publicExports: pkg.exports ?? null,
    internalOmegaModuleExports: internalExports,
    checks,
    failures,
    result: failures.length === 0 ? "PASS" : "FAIL"
  }, null, 2));

  if (failures.length > 0) process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({
    result: "FAIL",
    error: error instanceof Error ? error.message : String(error),
    checks,
    failures
  }, null, 2));
  process.exitCode = 1;
}
