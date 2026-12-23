import crypto from "node:crypto";

const DEFAULT_BASE_URL = "https://sonarcloud.io";
const DEFAULT_ORGANIZATION = "harimitras";
const DEFAULT_BRANCH = "main";
const DEFAULT_TOKEN_ENVIRONMENT_VARIABLE = "SONARQUBE_TOKEN";
const MAX_PAGE_SIZE = 500;
const SEVERITY_RANK = new Map([
  ["BLOCKER", 0],
  ["CRITICAL", 1],
  ["HIGH", 2],
  ["MAJOR", 3],
  ["MEDIUM", 4],
  ["MINOR", 5],
  ["LOW", 6],
  ["INFO", 7]
]);

function fail(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function canonicalJson(value) {
  return JSON.stringify(value);
}

function responseDigest(value) {
  return crypto.createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function assertNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw fail("SONARQUBE_CONFIGURATION_ERROR", `${name} must be a non-empty string`);
  }
}

function normalizeSeverity(issue) {
  if (typeof issue.severity === "string") return issue.severity.toUpperCase();
  if (Array.isArray(issue.impacts)) {
    const severities = issue.impacts
      .map((impact) => impact?.severity)
      .filter((severity) => typeof severity === "string")
      .map((severity) => severity.toUpperCase())
      .filter((severity) => SEVERITY_RANK.has(severity));
    severities.sort((left, right) => SEVERITY_RANK.get(left) - SEVERITY_RANK.get(right));
    return severities[0] ?? null;
  }
  return null;
}

function normalizeIssue(issue, projectKey) {
  if (issue === null || typeof issue !== "object" || Array.isArray(issue)) {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "issues must contain objects");
  }
  if (typeof issue.key !== "string" || issue.key.trim() === "") {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "issue.key must be a non-empty string");
  }
  if (typeof issue.rule !== "string" || issue.rule.trim() === "") {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "issue.rule must be a non-empty string");
  }
  if (typeof issue.component !== "string" || issue.component.trim() === "") {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "issue.component must be a non-empty string");
  }

  const line = issue.line ?? issue.textRange?.startLine ?? null;
  if (line !== null && (!Number.isInteger(line) || line < 1)) {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "issue line must be a positive integer or null");
  }

  const componentPrefix = `${projectKey}:`;
  const file = issue.component.startsWith(componentPrefix)
    ? issue.component.slice(componentPrefix.length)
    : issue.component;
  const severity = normalizeSeverity(issue);
  const status = issue.issueStatus ?? issue.status ?? null;

  return {
    key: issue.key,
    rule: issue.rule,
    severity,
    file,
    line,
    status
  };
}

function validatePage(payload) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "response must be an object");
  }
  if (!payload.paging || typeof payload.paging !== "object" || Array.isArray(payload.paging)) {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "response.paging is required");
  }
  const { pageIndex, pageSize, total } = payload.paging;
  if (!Number.isInteger(pageIndex) || pageIndex < 1 || !Number.isInteger(pageSize) || pageSize < 1 || !Number.isInteger(total) || total < 0) {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "response.paging is invalid");
  }
  if (!Array.isArray(payload.issues)) {
    throw fail("SONARQUBE_MALFORMED_RESPONSE", "response.issues must be an array");
  }
  return { pageIndex, pageSize, total, issues: payload.issues };
}

function compareFindings(left, right) {
  const severityOrder = (SEVERITY_RANK.get(left.severity) ?? Number.MAX_SAFE_INTEGER) - (SEVERITY_RANK.get(right.severity) ?? Number.MAX_SAFE_INTEGER);
  if (severityOrder !== 0) return severityOrder;
  const fileOrder = left.file.localeCompare(right.file);
  if (fileOrder !== 0) return fileOrder;
  const lineOrder = left.line - right.line;
  if (lineOrder !== 0) return lineOrder;
  const ruleOrder = left.rule.localeCompare(right.rule);
  if (ruleOrder !== 0) return ruleOrder;
  return left.key.localeCompare(right.key);
}

/**
 * Priority: highest severity first, then file path, line, rule, and issue key.
 * The latter fields make ties deterministic across API response ordering.
 */
export function selectEligibleFinding(issues) {
  if (!Array.isArray(issues)) throw fail("SONARQUBE_SELECTION_ERROR", "issues must be an array");
  const eligible = issues.filter((issue) => issue.status === "OPEN" && issue.line !== null && issue.severity !== null && issue.file !== "");
  if (eligible.length === 0) return { outcome: "NO_ACTION", finding: null };
  const [finding] = [...eligible].sort(compareFindings);
  return {
    outcome: "FINDING_SELECTED",
    finding: {
      key: finding.key,
      rule: finding.rule,
      severity: finding.severity,
      file: finding.file,
      line: finding.line
    }
  };
}

export class SonarQubeApiError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "SonarQubeApiError";
    this.code = code;
  }
}

export class SonarQubeCloudClient {
  constructor({ projectKey, organization = DEFAULT_ORGANIZATION, branch = DEFAULT_BRANCH, baseUrl = DEFAULT_BASE_URL, tokenEnvironmentVariable = DEFAULT_TOKEN_ENVIRONMENT_VARIABLE, env = process.env, fetchImpl = globalThis.fetch } = {}) {
    assertNonEmptyString(projectKey, "projectKey");
    assertNonEmptyString(organization, "organization");
    assertNonEmptyString(branch, "branch");
    assertNonEmptyString(baseUrl, "baseUrl");
    assertNonEmptyString(tokenEnvironmentVariable, "tokenEnvironmentVariable");
    let parsedBaseUrl;
    try {
      parsedBaseUrl = new URL(baseUrl);
    } catch {
      throw fail("SONARQUBE_CONFIGURATION_ERROR", "baseUrl must be a valid HTTPS URL");
    }
    if (parsedBaseUrl.protocol !== "https:") {
      throw fail("SONARQUBE_CONFIGURATION_ERROR", "baseUrl must use HTTPS");
    }
    if (typeof fetchImpl !== "function") throw fail("SONARQUBE_CONFIGURATION_ERROR", "fetch is unavailable");
    this.projectKey = projectKey;
    this.organization = organization;
    this.branch = branch;
    this.baseUrl = parsedBaseUrl;
    this.tokenEnvironmentVariable = tokenEnvironmentVariable;
    this.env = env;
    this.fetchImpl = fetchImpl;
  }

  token() {
    const token = this.env[this.tokenEnvironmentVariable];
    if (typeof token !== "string" || token.length === 0) {
      throw new SonarQubeApiError("SONARQUBE_AUTHENTICATION_ERROR", `missing ${this.tokenEnvironmentVariable}`);
    }
    return token;
  }

  async requestPage(page) {
    const url = new URL("/api/issues/search", this.baseUrl);
    url.searchParams.set("organization", this.organization);
    url.searchParams.set("componentKeys", this.projectKey);
    url.searchParams.set("branch", this.branch);
    url.searchParams.set("issueStatuses", "OPEN");
    url.searchParams.set("p", String(page));
    url.searchParams.set("ps", String(MAX_PAGE_SIZE));
    url.searchParams.set("s", "IMPACT_RANK");
    url.searchParams.set("asc", "false");

    const token = this.token();
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`
        }
      });
    } catch {
      throw new SonarQubeApiError("SONARQUBE_NETWORK_ERROR", "request failed");
    }
    if (!response || typeof response.ok !== "boolean" || typeof response.json !== "function") {
      throw new SonarQubeApiError("SONARQUBE_NETWORK_ERROR", "invalid fetch response");
    }
    if (!response.ok) {
      throw new SonarQubeApiError("SONARQUBE_HTTP_ERROR", `request returned HTTP ${response.status}`);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new SonarQubeApiError("SONARQUBE_MALFORMED_RESPONSE", "response was not valid JSON");
    }
    return { payload, page: validatePage(payload) };
  }

  async fetchIssues() {
    const pages = [];
    const first = await this.requestPage(1);
    pages.push(first);
    const pageCount = Math.max(1, Math.ceil(first.page.total / first.page.pageSize));
    for (let page = 2; page <= pageCount; page += 1) pages.push(await this.requestPage(page));
    const issues = pages.flatMap(({ page }) => page.issues.map((issue) => normalizeIssue(issue, this.projectKey)));
    return {
      issues,
      responseDigest: responseDigest(pages.map(({ payload }) => payload)),
      paging: { total: first.page.total, pages: pages.length }
    };
  }

  async findOneEligibleFinding() {
    const result = await this.fetchIssues();
    return { ...selectEligibleFinding(result.issues), responseDigest: result.responseDigest, paging: result.paging };
  }
}

export const SONARQUBE_DEFAULT_BASE_URL = DEFAULT_BASE_URL;
export const SONARQUBE_DEFAULT_ORGANIZATION = DEFAULT_ORGANIZATION;
export const SONARQUBE_DEFAULT_BRANCH = DEFAULT_BRANCH;
export const SONARQUBE_DEFAULT_TOKEN_ENVIRONMENT_VARIABLE = DEFAULT_TOKEN_ENVIRONMENT_VARIABLE;
