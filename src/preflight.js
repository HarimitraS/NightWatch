import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = path.join(workspaceRoot, "config", "nightwatch.config.json");

function fail(message, details = {}) {
  return {
    ok: false,
    error: message,
    details
  };
}

function runGit(repositoryPath, args) {
  try {
    return {
      ok: true,
      output: execFileSync("git", ["-C", repositoryPath, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim()
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function readConfig(filePath = configPath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function isAbsolutePath(value) {
  return typeof value === "string" && path.isAbsolute(value);
}

function isPathInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function validateConfig(config) {
  const repository = config.repository;
  if (!repository || !isAbsolutePath(repository.path)) {
    return fail("repository.path must be an absolute path");
  }
  if (typeof repository.targetBranch !== "string" || repository.targetBranch.length === 0) {
    return fail("repository.targetBranch must be a non-empty string");
  }
  if (typeof repository.baselineHead !== "string" || !/^[0-9a-f]{40}$/i.test(repository.baselineHead)) {
    return fail("repository.baselineHead must be a full commit hash");
  }
  if (repository.allowWorktreeCreation !== false) {
    return fail("repository.allowWorktreeCreation must remain false during preflight");
  }
  return { ok: true };
}

export function runPreflight({ configFilePath = configPath } = {}) {
  const config = readConfig(configFilePath);
  const configResult = validateConfig(config);
  if (!configResult.ok) return configResult;

  const repositoryPath = path.resolve(config.repository.path);
  if (!fs.existsSync(repositoryPath) || !fs.statSync(repositoryPath).isDirectory()) {
    return fail("configured repository path does not exist or is not a directory", { repositoryPath });
  }

  const resolvedRepositoryPath = fs.realpathSync(repositoryPath);
  const resolvedWorkspaceRoot = fs.realpathSync(workspaceRoot);
  if (resolvedRepositoryPath === resolvedWorkspaceRoot || isPathInside(resolvedRepositoryPath, resolvedWorkspaceRoot)) {
    return fail("configured repository must not be the NightWatch workspace", {
      repositoryPath: resolvedRepositoryPath,
      workspaceRoot: resolvedWorkspaceRoot
    });
  }

  const insideWorkTree = runGit(resolvedRepositoryPath, ["rev-parse", "--is-inside-work-tree"]);
  if (!insideWorkTree.ok || insideWorkTree.output !== "true") {
    return fail("configured path is not a Git work tree", { gitError: insideWorkTree.error });
  }

  const root = runGit(resolvedRepositoryPath, ["rev-parse", "--show-toplevel"]);
  if (!root.ok || !root.output) {
    return fail("Git repository root could not be determined", { gitError: root.error });
  }
  const gitRoot = fs.realpathSync(path.resolve(root.output));
  if (gitRoot !== resolvedRepositoryPath) {
    return fail("configured path is not the Git repository root", {
      configuredPath: resolvedRepositoryPath,
      gitRoot
    });
  }

  const branch = runGit(resolvedRepositoryPath, ["branch", "--show-current"]);
  if (!branch.ok || branch.output !== config.repository.targetBranch) {
    return fail("current branch does not match the configured target branch", {
      currentBranch: branch.output,
      targetBranch: config.repository.targetBranch,
      gitError: branch.error
    });
  }

  const head = runGit(resolvedRepositoryPath, ["rev-parse", "HEAD"]);
  if (!head.ok || !/^[0-9a-f]{40}$/i.test(head.output)) {
    return fail("repository HEAD is not a full commit hash", { head: head.output, gitError: head.error });
  }
  if (head.output !== config.repository.baselineHead) {
    return fail("repository HEAD does not match the configured baseline", {
      head: head.output,
      baselineHead: config.repository.baselineHead
    });
  }

  const status = runGit(resolvedRepositoryPath, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (!status.ok) {
    return fail("repository working-tree status could not be read", { gitError: status.error });
  }
  if (config.repository.requireCleanWorkingTree && status.output !== "") {
    return fail("repository has uncommitted or untracked changes", {
      status: status.output
    });
  }

  return {
    ok: true,
    repositoryPath: resolvedRepositoryPath,
    gitRoot,
    branch: branch.output,
    targetBranch: config.repository.targetBranch,
    head: head.output,
    workingTree: "clean",
    worktreeCreation: "not performed"
  };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const modulePath = path.resolve(fileURLToPath(import.meta.url));

if (invokedPath === modulePath) {
  let result;
  try {
    result = runPreflight();
  } catch (error) {
    result = fail("preflight could not complete", {
      error: error instanceof Error ? error.message : String(error)
    });
  }

  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
