import { createHash } from "node:crypto";
import {
  execFileSync,
} from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const required = (name) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};

const operation = required("OPERATION");
const workflowId = required("WORKFLOW_ID");
const sourceSha = required("SOURCE_SHA");
const version = required("VERSION");
const targetOrigin = required("TARGET_ORIGIN").replace(/\/$/, "");
const operationId = required("OPERATION_ID");
const artifactFilename = required("EVIDENCE_FILENAME");
const repository = required("GITHUB_REPOSITORY");
const runId = required("GITHUB_RUN_ID");
const workflowPath = required("WORKFLOW_PATH");
const baselineIdentity = process.env.BASELINE_IDENTITY?.trim() ?? "";
const candidateIdentity = process.env.CANDIDATE_IDENTITY?.trim() ?? "";
const targetIdentity = process.env.TARGET_IDENTITY?.trim() ?? "";
const sampleCount = Number(process.env.OBSERVATION_SAMPLES ?? "100");
const percentages = {
  preview: Number(process.env.PREVIEW_PERCENT ?? "0"),
  canary: Number(process.env.CANARY_PERCENT ?? "10"),
  ramp: Number(process.env.RAMP_PERCENT ?? "50"),
  full: Number(process.env.FULL_PERCENT ?? "100"),
};

const now = () => new Date().toISOString();
const sha256 = (value) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const digestFromIdentity = (value, label) => {
  const digest = value.match(/sha256:[0-9a-f]{64}$/)?.[0];
  if (!digest) throw new Error(`${label} is missing a sha256 digest`);
  return digest;
};
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
};
const recordDigest = (record) => sha256(JSON.stringify(canonical(record)));
const candidateDigest = candidateIdentity
  ? digestFromIdentity(candidateIdentity, "candidate identity")
  : sha256(`${sourceSha}:${version}:progressive-candidate`);
const abandonedDigest = targetIdentity
  ? digestFromIdentity(targetIdentity, "target identity")
  : candidateDigest;
const baselineDigest = digestFromIdentity(
  baselineIdentity,
  "baseline identity",
);

function controlWorktree() {
  execFileSync("git", ["fetch", "origin", "control"], { stdio: "inherit" });
  const directory = mkdtempSync(join(tmpdir(), "release-line-control-"));
  execFileSync(
    "git",
    ["worktree", "add", "--detach", directory, "origin/control"],
    { stdio: "inherit" },
  );
  return directory;
}

function readControl() {
  execFileSync("git", ["fetch", "origin", "control"], { stdio: "inherit" });
  return JSON.parse(
    execFileSync("git", ["show", "origin/control:traffic.json"], {
      encoding: "utf8",
    }),
  );
}

function updateControl(update, message) {
  const directory = controlWorktree();
  try {
    const path = join(directory, "traffic.json");
    const current = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      `${JSON.stringify(
        { ...current, ...update, updatedAt: now() },
        null,
        2,
      )}\n`,
    );
    execFileSync("git", ["-C", directory, "config", "user.name", "Release Line Progressive Conformance"]);
    execFileSync("git", ["-C", directory, "config", "user.email", "release-line-progressive@users.noreply.github.com"]);
    execFileSync("git", ["-C", directory, "add", "traffic.json"]);
    execFileSync("git", ["-C", directory, "commit", "-m", message], {
      stdio: "inherit",
    });
    const controlSha = execFileSync(
      "git",
      ["-C", directory, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    execFileSync("git", ["-C", directory, "push", "origin", "HEAD:control"], {
      stdio: "inherit",
    });
    return controlSha;
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", directory]);
    rmSync(directory, { recursive: true, force: true });
  }
}

function resolveControlSha() {
  const line = execFileSync(
    "git",
    ["ls-remote", "origin", "refs/heads/control"],
    { encoding: "utf8" },
  ).trim();
  const controlSha = line.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/.test(controlSha)) {
    throw new Error("Control branch did not resolve to an immutable commit");
  }
  return controlSha;
}

async function targetRequest(parameters, controlSha) {
  const url = new URL(targetOrigin);
  for (const [key, value] of Object.entries(parameters)) {
    url.searchParams.set(key, String(value));
  }
  url.searchParams.set("control_sha", controlSha);
  const response = await fetch(url, { headers: { "Cache-Control": "no-cache" } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    throw new Error(
      `Target request failed (${response.status}): ${JSON.stringify(body)}`,
    );
  }
  return body;
}

async function waitForTarget(expectedPercent, expectation, controlSha) {
  let last = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      last = await targetRequest(expectation.query, controlSha);
      if (
        last.candidatePercent === expectedPercent &&
        last.served === expectation.served
      ) {
        return last;
      }
    } catch (error) {
      last = { error: error instanceof Error ? error.message : String(error) };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Target did not converge: ${JSON.stringify(last)}`);
}

function stageForOperation(value) {
  if (value.includes("preview")) return "preview";
  if (value.includes("canary")) return "canary";
  if (value.includes("ramp")) return "ramp";
  if (value.includes("full")) return "full";
  return null;
}

function fact(factType, payload, observedAt) {
  return {
    factId: `${operation}-${runId}`,
    factType,
    payload,
    issuer: `github-actions:${runId}`,
    observedAt,
  };
}

function productionRecords(releaseVersion, evidenceDigest, observedAt) {
  const execution = {
    provider: "github-actions",
    pipelineId: workflowPath,
    runId,
    jobId: null,
    runUrl: `https://github.com/${repository}/actions/runs/${runId}`,
  };
  const release = {
    version: releaseVersion,
    gitSha: sourceSha,
    operationId,
    evidenceDigest,
  };
  const member = {
    schemaVersion: 1,
    projectId: "release-line-example-progressive",
    publicationUnitId: "web",
    unitKind: "static-site",
    release,
    execution,
    target: {
      kind: "static-site-deployment",
      provider: "cloudflare-workers",
      deploymentId: `release-line-example-progressive-target:${releaseVersion}`,
      environment: "production",
      resource: targetOrigin,
    },
    observedAt,
  };
  const memberDigest = recordDigest(member);
  const product = {
    schemaVersion: 1,
    projectId: "release-line-example-progressive",
    publicationUnitId: "product",
    unitKind: "product",
    release,
    execution,
    target: {
      kind: "product-composition",
      members: [{ publicationUnitId: "web", recordDigest: memberDigest }],
    },
    observedAt,
  };
  return {
    product,
    productDigest: recordDigest(product),
    members: [member],
  };
}

async function execute() {
  const observedAt = now();
  let evidence;
  let facts;
  let production = {};

  if (operation === "freeze-progressive-product-candidate") {
    updateControl(
      {
        candidateVersion: version,
        candidateSourceSha: sourceSha,
        candidateDigest,
        candidatePercent: 0,
        failureStage: null,
      },
      `freeze progressive candidate ${version}`,
    );
    evidence = {
      "source-sha": sourceSha,
      "target-version": version,
      "baseline-production-record-digest": baselineDigest,
      "target-production-record-digest": candidateDigest,
    };
    facts = [fact("product.progressive-candidate-frozen", evidence, observedAt)];
    production = {
      candidateIdentity: `progressive-candidate:${version}@${candidateDigest}`,
    };
  } else if (
    operation.startsWith("deploy-progressive-product-preview") ||
    operation.startsWith("shift-progressive-product-")
  ) {
    const stage = stageForOperation(operation);
    const percent = percentages[stage];
    const controlSha = updateControl(
      { candidatePercent: percent },
      `shift ${stage} traffic to ${percent}%`,
    );
    await waitForTarget(percent, {
      query:
        stage === "preview"
          ? { stage, mode: "preview", bucket: 0 }
          : { stage, bucket: stage === "full" ? 99 : 0 },
      served: "candidate",
    }, controlSha);
    const payload = {
      stage,
      "traffic-percent": percent,
      "deployment-identity": `${targetOrigin}#candidate=${version}`,
      "baseline-production-record-digest": baselineDigest,
      "target-production-record-digest": candidateDigest,
    };
    const factType = {
      preview: "product.progressive-preview-deployed",
      canary: "product.progressive-canary-traffic",
      ramp: "product.progressive-ramp-traffic",
      full: "product.progressive-full-traffic",
    }[stage];
    evidence = payload;
    facts = [fact(factType, payload, observedAt)];
  } else if (operation.startsWith("observe-progressive-product-")) {
    const stage = stageForOperation(operation);
    const expectedPercent = percentages[stage];
    const controlSha = resolveControlSha();
    const windowStart = now();
    let candidateResponses = 0;
    for (let bucket = 0; bucket < sampleCount; bucket += 1) {
      const body = await targetRequest(
        stage === "preview"
          ? { stage, mode: "preview", bucket: bucket % 100 }
          : { stage, bucket: bucket % 100 },
        controlSha,
      );
      if (body.candidatePercent !== expectedPercent) {
        throw new Error(
          `Expected ${expectedPercent}% control, got ${body.candidatePercent}%`,
        );
      }
      if (body.served === "candidate") candidateResponses += 1;
    }
    const expectedCandidates =
      stage === "preview"
        ? sampleCount
        : Math.round((sampleCount * expectedPercent) / 100);
    if (candidateResponses !== expectedCandidates) {
      throw new Error(
        `Expected ${expectedCandidates} candidate responses, got ${candidateResponses}`,
      );
    }
    evidence = {
      stage,
      "traffic-percent": expectedPercent,
      verdict: "passed",
      "sample-count": sampleCount,
      "window-start": windowStart,
      "window-end": now(),
      "baseline-production-record-digest": baselineDigest,
      "target-production-record-digest": candidateDigest,
    };
    facts = [
      fact(`product.progressive-${stage}-observed`, evidence, observedAt),
    ];
  } else if (operation.startsWith("approve-progressive-product-")) {
    const stage = stageForOperation(operation);
    evidence = {
      stage,
      decision: "promote",
      reason: "manual-release-line-approval",
      "decided-at": observedAt,
      "baseline-production-record-digest": baselineDigest,
      "target-production-record-digest": candidateDigest,
    };
    facts = [
      fact(`product.progressive-${stage}-approved`, evidence, observedAt),
    ];
  } else if (operation === "finalize-progressive-product-production") {
    const records = productionRecords(version, candidateDigest, observedAt);
    evidence = {
      "previous-production-record-digest": baselineDigest,
      "production-record-digest": records.productDigest,
      "release-identity": `progressive-product:${version}:${records.productDigest}`,
      "traffic-percent": 100,
    };
    facts = [
      fact("product.progressive-production-record", evidence, observedAt),
    ];
    production = {
      productionRecord: records.product,
      productionRecordDigest: records.productDigest,
      memberProductionRecords: records.members,
    };
  } else if (operation === "restore-progressive-product-baseline") {
    const control = readControl();
    const controlSha = updateControl(
      { candidatePercent: 0, failureStage: null },
      `restore progressive baseline ${control.baselineVersion}`,
    );
    await waitForTarget(0, {
      query: { stage: "rollback", bucket: 0 },
      served: "baseline",
    }, controlSha);
    const records = productionRecords(
      control.baselineVersion,
      baselineDigest,
      observedAt,
    );
    evidence = {
      "restored-production-record-digest": records.productDigest,
      "abandoned-production-record-digest": abandonedDigest,
      "traffic-percent": 0,
      "restored-at": observedAt,
    };
    facts = [
      fact("product.progressive-baseline-restored", evidence, observedAt),
    ];
    production = {
      productionRecord: records.product,
      productionRecordDigest: records.productDigest,
      memberProductionRecords: records.members,
    };
  } else {
    throw new Error(`Unsupported progressive operation: ${operation}`);
  }

  const envelope = {
    schemaVersion: 1,
    projectId: "release-line-example-progressive",
    publicationUnitId: "product",
    productParticipation: "excluded",
    template: { templateId: "progressive-product-production", version: 1 },
    capability: { capabilityId: operation, version: 1 },
    operation,
    sourceSha,
    workflowId,
    observedAt,
    evidence,
    facts,
    ...production,
  };
  mkdirSync("out", { recursive: true });
  writeFileSync(
    join("out", artifactFilename),
    `${JSON.stringify(envelope, null, 2)}\n`,
  );
}

await execute();
