import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const workflowFiles = readdirSync(new URL(".github/workflows/", root)).filter((f) => f.endsWith(".yml")).map((f) => `.github/workflows/${f}`);
const actionFiles = readdirSync(new URL("actions/", root)).map((name) => `actions/${name}/action.yml`);
const files = [...workflowFiles, ...actionFiles].sort();

test("the shared pieces exist", () => {
  assert.deepEqual(actionFiles.sort(), ["actions/after-release/action.yml", "actions/record-tested-tree/action.yml", "actions/start-check/action.yml"]);
  assert.ok(workflowFiles.includes(".github/workflows/publish-ghcr-manifest.yml"));
});

test("every uses: reference is pinned to a full 40-char commit SHA, with its version in a comment", () => {
  for (const file of files) {
    for (const [line, ref] of read(file).matchAll(/^\s*-?\s*uses:\s*([^\s#]+).*$/gm)) {
      assert.match(ref, /@[0-9a-f]{40}$/, `${file}: unpinned action reference ${ref}`);
      assert.match(line, / # v\d+/, `${file}: missing version comment on ${ref}`);
    }
  }
});

test("no workflow interpolates any expression directly inside run: shell blocks", () => {
  for (const file of files) {
    const content = read(file);
    const lines = content.split("\n");
    let inRun = false;
    let runIndent = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const runMatch = line.match(/^(\s*)(?:-\s+)?run:\s*\|?/);
      if (runMatch) {
        inRun = true;
        runIndent = runMatch[1].length;
        if (line.includes("${{")) {
          assert.fail(`${file}:${i + 1}: direct expression interpolation on run: line`);
        }
        continue;
      }
      if (inRun) {
        if (line.trim() === "") continue;
        const indent = line.match(/^(\s*)/)[1].length;
        if (indent <= runIndent) {
          inRun = false;
        } else if (line.includes("${{")) {
          assert.fail(`${file}:${i + 1}: direct expression interpolation inside run: block`);
        }
      }
    }
  }
});

test("every job has a timeout, and no step hides a failure", () => {
  for (const file of workflowFiles) {
    const content = read(file);
    const jobs = content.slice(content.indexOf("\njobs:\n")).match(/^  [a-z][\w-]*:$/gm) ?? [];
    assert.ok(jobs.length > 0, file);
    assert.equal((content.match(/^    timeout-minutes: \d+$/gm) ?? []).length, jobs.length, `${file}: a job has no timeout`);
  }
  for (const file of files) assert.doesNotMatch(read(file), /continue-on-error/, file);
});

test("publish-ghcr-manifest authorizes first, keeps job id publish, orders the contract and reports an accurate status", () => {
  const pub = read(".github/workflows/publish-ghcr-manifest.yml");
  assert.match(pub, /^jobs:\n  publish:\n    name: Publish qualified image\n/m, "called job id must stay publish");
  assert.match(pub, /group: \$\{\{ inputs\.concurrency_group \}\}\n\s+cancel-in-progress: false\n(\s+#.*\n)?\s+queue: max\n/, "a late superseded run must not cancel the current one");
  assert.match(pub, /check_result:/, "must require check_result input");
  const steps = pub.slice(pub.indexOf("    steps:")).split(/^      - /m).slice(1);
  assert.match(steps[0], /id: gate\n/, "authorization must be the first step");
  for (const guard of ['"$CHECK_RESULT" != "success"', '"$REF_NAME" != "refs/heads/main"', '"$AUTO_PUBLISH" != "1"', '"$PUBLISH_ONLY" != "true"', "git/ref/heads/main"]) {
    assert.ok(steps[0].includes(guard), guard);
  }
  for (const step of steps.slice(1, -1)) {
    assert.match(step, /if: steps\.gate\.outputs\.proceed == 'true'/, `unguarded step: ${step.split("\n")[0]}`);
  }
  const lookup = steps.findIndex((step) => step.includes('"$MANIFEST_SCRIPT" lookup'));
  for (const step of steps.slice(lookup + 1, -1)) {
    assert.match(step, /steps\.existing\.outputs\.superseded != 'true'/, `runs after a superseded lookup: ${step.split("\n")[0]}`);
  }

  const order = [
    "name: Build and publish the candidate",
    'node -- "$SMOKE_SCRIPT"',
    "id: current_main_late",
    'node -- "$MANIFEST_SCRIPT" prepare',
    'node -- "$CONTRACT_SCRIPT" create --output release-contract.json',
    "name: Store the release contract",
    'node -- "$MANIFEST_SCRIPT" advance',
    "id: outcome",
  ].map((marker) => pub.indexOf(marker));
  assert.ok(order[0] > 0);
  assert.deepEqual(order, [...order].sort((x, y) => x - y), "build, smoke, late main check, prepare, create, upload, advance, outcome");
  for (const step of steps.slice(steps.findIndex((s) => s.includes("id: release")), -1)) {
    assert.match(step, /steps\.current_main_late\.outputs\.superseded != 'true'/);
  }

  assert.match(pub, /Rollback requires a previously qualified image/, "must refuse rollback rebuild");
  assert.match(steps.at(-1), /if \[ "\$JOB_STATUS" != "success" \]; then\n\s+status=failed/, "a failed job is never reported as published");
  const outcome = steps.at(-1).slice(steps.at(-1).indexOf("run: |\n") + 7).replace(/^ {10}/gm, "");
  const report = (event, env) => {
    const dir = mkdtempSync(join(tmpdir(), "outcome-"));
    try {
      const run = spawnSync("bash", ["-c", outcome], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, RELEASE_SHA: "a".repeat(40), GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"), JOB_STATUS: "success", GATE_STATUS: "authorized", SUPERSEDED: "false", ADVANCE_OUTCOME: "skipped", UNCHANGED: "false", ...env },
      });
      return [run.status, readFileSync(join(dir, "out"), "utf8").trim()];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const overtaken of [{ GATE_STATUS: "superseded" }, { SUPERSEDED: "true" }]) {
    assert.deepEqual(report("push", overtaken), [0, "status=superseded"], "the newer push publishes itself");
    assert.deepEqual(report("workflow_dispatch", overtaken), [1, "status=superseded"], "nothing else would publish");
  }
  assert.deepEqual(report("workflow_dispatch", { ADVANCE_OUTCOME: "success" }), [0, "status=published"]);
  assert.deepEqual(report("workflow_dispatch", { UNCHANGED: "true" }), [0, "status=published"]);
  assert.deepEqual(report("workflow_dispatch", { GATE_STATUS: "held" }), [0, "status=held"]);
  assert.ok(pub.indexOf("SOURCE_COMMIT=${{ env.RELEASE_SHA }}") > pub.indexOf("${{ inputs.build_args }}"), "SOURCE_COMMIT must follow inputs.build_args");
  assert.doesNotMatch(pub.slice(pub.indexOf("build-args: |"), pub.indexOf("          secrets:")), /secrets\./, "no secret in build arguments");
});

test("start-check skips on a lookup answer only, and prepares nothing after a skip", () => {
  const action = read("actions/start-check/action.yml");
  assert.match(action, /if: inputs\.lookup == 'true' && \(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\)/);
  const steps = action.slice(action.indexOf("  steps:")).split(/^    - /m).slice(2);
  assert.equal(steps.length, 5);
  for (const step of steps) assert.match(step, /steps\.lookup\.outputs\.skip != 'true'/, step.split("\n")[0]);
  assert.match(action, /persist-credentials: false/);
  assert.match(action, /\n  skip:\n.*\n    value: \$\{\{ steps\.lookup\.outputs\.skip == 'true' \}\}\n/, "only a tree or a release that was tested may skip the suite");
});

test("after-release waits, purges, then submits, from main only", () => {
  const action = read("actions/after-release/action.yml");
  const steps = action.slice(action.indexOf("  steps:")).split(/^    - /m).slice(1);
  assert.match(steps[0], /inputs\.check_only != 'true' && github\.ref != 'refs\/heads\/main'[\s\S]*exit 1/);
  const order = ["wait-for-release.sh", 'purge.sh"\n\n', "cache/restore@", "scripts/indexnow-sync.mjs; then", "cache/save@"].map((marker) => action.indexOf(marker));
  assert.ok(order[0] > 0);
  assert.deepEqual(order, [...order].sort((x, y) => x - y));
  for (const step of steps.slice(1)) assert.match(step, /inputs\.check_only (!=|==) 'true'/, step.split("\n")[0]);
  assert.match(action, /restore-keys: \|\n\s+indexnow-v1__\$\{\{ inputs\.site \}\}__\n\s+indexnow-v1-\$\{\{ inputs\.site \}\}-/, "existing IndexNow state must survive the migration");
});
