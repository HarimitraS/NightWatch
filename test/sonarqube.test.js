import assert from "node:assert/strict";
import test from "node:test";
import {
  SonarQubeCloudClient,
  selectEligibleFinding
} from "../src/sonarqube/client.js";

const projectKey = "HarimitraS_Corpus_Callosum";
const knownIssue = {
  key: "known-python-6985",
  rule: "python:S6985",
  severity: "HIGH",
  component: `${projectKey}:24_gan_generation/32_generate_remaining.py`,
  line: 163,
  issueStatus: "OPEN",
  message: "Known Task 5 issue"
};

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    }
  };
}

function clientWithResponses(responses, env = { SONARQUBE_TOKEN: "mock-token" }) {
  const requests = [];
  let responseIndex = 0;
  const client = new SonarQubeCloudClient({
    projectKey,
    env,
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), options });
      const response = responses[Math.min(responseIndex, responses.length - 1)];
      responseIndex += 1;
      if (response instanceof Error) throw response;
      return response;
    }
  });
  return { client, requests };
}

function page(issues, total = issues.length, pageIndex = 1, pageSize = 500) {
  return jsonResponse({ paging: { pageIndex, pageSize, total }, issues });
}

test("selects the known python:S6985 issue and records normalized fields", async () => {
  const { client, requests } = clientWithResponses([page([knownIssue])]);
  const result = await client.findOneEligibleFinding();

  assert.equal(result.outcome, "FINDING_SELECTED");
  assert.deepEqual(result.finding, {
    key: knownIssue.key,
    rule: "python:S6985",
    severity: "HIGH",
    file: "24_gan_generation/32_generate_remaining.py",
    line: 163
  });
  assert.match(result.responseDigest, /^[0-9a-f]{64}$/);
  assert.equal(result.paging.total, 1);
  assert.equal(requests[0].url.pathname, "/api/issues/search");
  assert.equal(requests[0].url.searchParams.get("organization"), "harimitras");
  assert.equal(requests[0].url.searchParams.get("componentKeys"), projectKey);
  assert.equal(requests[0].url.searchParams.get("branch"), "main");
  assert.equal(requests[0].url.searchParams.get("issueStatuses"), "OPEN");
  assert.equal(requests[0].url.searchParams.get("ps"), "500");
  assert.equal(requests[0].options.headers.Authorization, "Bearer mock-token");
});

test("selection is deterministic and prioritizes severity before tie-breakers", () => {
  const result = selectEligibleFinding([
    { key: "z", rule: "python:S2", severity: "HIGH", file: "b.py", line: 2, status: "OPEN" },
    { key: "a", rule: "python:S1", severity: "HIGH", file: "a.py", line: 10, status: "OPEN" },
    { key: "critical", rule: "python:S3", severity: "CRITICAL", file: "z.py", line: 1, status: "OPEN" }
  ]);
  assert.equal(result.finding.key, "critical");

  const lineTie = selectEligibleFinding([
    { key: "line-10", rule: "python:S1", severity: "HIGH", file: "same.py", line: 10, status: "OPEN" },
    { key: "line-2", rule: "python:S1", severity: "HIGH", file: "same.py", line: 2, status: "OPEN" }
  ]);
  assert.equal(lineTie.finding.key, "line-2");
});

test("returns honest NO_ACTION for an empty issue response", async () => {
  const { client } = clientWithResponses([page([])]);
  const result = await client.findOneEligibleFinding();
  assert.equal(result.outcome, "NO_ACTION");
  assert.equal(result.finding, null);
  assert.match(result.responseDigest, /^[0-9a-f]{64}$/);
});

test("does not select closed, line-less, or incomplete issues", async () => {
  const { client } = clientWithResponses([page([
    { ...knownIssue, key: "closed", issueStatus: "CLOSED" },
    { ...knownIssue, key: "line-less", line: null },
    { ...knownIssue, key: "missing-severity", severity: undefined }
  ])]);
  const result = await client.findOneEligibleFinding();
  assert.equal(result.outcome, "NO_ACTION");
});

test("fetches all pages before making the deterministic selection", async () => {
  const first = page([], 501, 1, 500);
  const second = page([knownIssue], 501, 2, 500);
  const { client, requests } = clientWithResponses([first, second]);
  const result = await client.findOneEligibleFinding();
  assert.equal(result.finding.key, knownIssue.key);
  assert.equal(result.paging.pages, 2);
  assert.deepEqual(requests.map(({ url }) => url.searchParams.get("p")), ["1", "2"]);
});

test("rejects missing authentication without exposing token material", async () => {
  const { client } = clientWithResponses([page([knownIssue])], {});
  await assert.rejects(
    () => client.findOneEligibleFinding(),
    (error) => error.code === "SONARQUBE_AUTHENTICATION_ERROR" && !error.message.includes("mock-token")
  );
});

test("handles HTTP and network failures without response-body or token leakage", async () => {
  const { client: httpClient } = clientWithResponses([jsonResponse({ error: "do not expose this" }, 401)]);
  await assert.rejects(
    () => httpClient.findOneEligibleFinding(),
    (error) => error.code === "SONARQUBE_HTTP_ERROR" && !error.message.includes("do not expose this") && !error.message.includes("mock-token")
  );

  const { client: networkClient } = clientWithResponses([new Error("network token=mock-token detail")]);
  await assert.rejects(
    () => networkClient.findOneEligibleFinding(),
    (error) => error.code === "SONARQUBE_NETWORK_ERROR" && !error.message.includes("mock-token")
  );
});

test("rejects malformed API responses", async () => {
  const { client: missingIssues } = clientWithResponses([jsonResponse({ paging: { pageIndex: 1, pageSize: 500, total: 0 } })]);
  await assert.rejects(() => missingIssues.findOneEligibleFinding(), /SONARQUBE_MALFORMED_RESPONSE/);

  const { client: invalidIssue } = clientWithResponses([page([{ ...knownIssue, key: "" }])]);
  await assert.rejects(() => invalidIssue.findOneEligibleFinding(), /SONARQUBE_CONFIGURATION_ERROR|SONARQUBE_MALFORMED_RESPONSE/);
});

test("rejects insecure or invalid client configuration", () => {
  assert.throws(() => new SonarQubeCloudClient({ projectKey, baseUrl: "http://sonarcloud.invalid" }), /SONARQUBE_CONFIGURATION_ERROR/);
  assert.throws(() => new SonarQubeCloudClient({ projectKey, organization: "", baseUrl: "https://sonarcloud.io" }), /SONARQUBE_CONFIGURATION_ERROR/);
  assert.throws(() => new SonarQubeCloudClient({ projectKey, branch: "", baseUrl: "https://sonarcloud.io" }), /SONARQUBE_CONFIGURATION_ERROR/);
  assert.throws(() => new SonarQubeCloudClient({ baseUrl: "https://sonarcloud.io" }), /SONARQUBE_CONFIGURATION_ERROR/);
});
