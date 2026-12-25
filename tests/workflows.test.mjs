import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

const stepsOf = (job) => job.slice(job.indexOf("    steps:")).split(/^      - /m).slice(1);
const scriptOf = (step) => step.slice(step.indexOf("run: |\n") + 7).split(/\n(?! {10}|$)/m)[0].replace(/^ {10}/gm, "");
const runScript = (script, env) => {
  const dir = mkdtempSync(join(tmpdir(), "outcome-"));
  try {
    const run = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, RELEASE_SHA: "a".repeat(40), GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"), ...env },
    });
    return [run.status, existsSync(join(dir, "out")) ? readFileSync(join(dir, "out"), "utf8").trim() : ""];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const publisher = read(".github/workflows/publish-ghcr-manifest.yml");
const publishAt = publisher.indexOf("\n  publish:\n");
const imageJob = publisher.slice(publisher.indexOf("\n  image:\n"), publishAt);
const publishJob = publisher.slice(publishAt);

test("the job that builds and starts the image cannot write production, and the one that writes production does neither", () => {
  assert.deepEqual(publisher.slice(publisher.indexOf("\njobs:\n")).match(/^  [a-z][\w-]*:$/gm), ["  image:", "  publish:"]);
  assert.match(publisher, /^permissions:\n  contents: read\n/m);
  assert.match(imageJob, /\n    runs-on: \$\{\{ inputs\.runs_on \}\}\n[\s\S]*\n    permissions:\n      contents: read\n      packages: write\n    outputs:/);
  assert.doesNotMatch(imageJob, /contents: write|" (prepare|advance)$/m);
  assert.match(publishJob, /\n    runs-on: \$\{\{ inputs\.publish_on \|\| inputs\.runs_on \}\}\n[\s\S]*\n    permissions:\n      contents: write\n    outputs:/);
  assert.doesNotMatch(publishJob, /docker|packages:|SMOKE_SCRIPT|secrets\.|path: source/);
  assert.match(publishJob, /IMAGE_DIGEST: \$\{\{ needs\.image\.outputs\.digest \}\}/);
  assert.match(publishJob, /if: \$\{\{ !cancelled\(\) && needs\.image\.result == 'success' && needs\.image\.outputs\.ready == 'true' \}\}/);
});

test("the image job authorizes first, guards every step and says why it stops", () => {
  const steps = stepsOf(imageJob);
  assert.match(imageJob, /CHECK_RESULT: \$\{\{ inputs\.check_result \}\}/, "must require check_result input");
  assert.match(steps[0], /id: gate\n/, "authorization must be the first step");
  for (const guard of ['"$CHECK_RESULT" != "success"', '"$REF_NAME" != "refs/heads/main"', '"$AUTO_PUBLISH" != "1"', '"$PUBLISH_ONLY" != "true"', "git/ref/heads/main"]) {
    assert.ok(steps[0].includes(guard), guard);
  }
  for (const step of steps.slice(1, -1)) {
    assert.match(step, /if: steps\.gate\.outputs\.proceed == 'true'/, `unguarded step: ${step.split("\n")[0]}`);
  }
  const lookup = steps.findIndex((step) => step.includes('"$MANIFEST_SCRIPT" lookup'));
  assert.ok(lookup > 0);
  for (const step of steps.slice(lookup + 1, -1)) {
    assert.match(step, /steps\.existing\.outputs\.superseded != 'true'/, `runs after a superseded lookup: ${step.split("\n")[0]}`);
  }
  assert.match(imageJob, /Rollback requires a previously qualified image/, "must refuse rollback rebuild");
  assert.ok(imageJob.indexOf("SOURCE_COMMIT=${{ env.RELEASE_SHA }}") > imageJob.indexOf("${{ inputs.build_args }}"), "SOURCE_COMMIT must follow inputs.build_args");
  assert.doesNotMatch(imageJob.slice(imageJob.indexOf("build-args: |"), imageJob.indexOf("          secrets:")), /secrets\./, "no secret in build arguments");

  assert.match(steps.at(-1), /id: outcome\n/);
  assert.doesNotMatch(steps.at(-1), /always\(\)/, "a failed build must never be ready");
  const outcome = (event, env) => runScript(scriptOf(steps.at(-1)), { GITHUB_EVENT_NAME: event, GITHUB_RUN_ATTEMPT: "2", GATE_STATUS: "authorized", SUPERSEDED: "false", ...env });
  assert.deepEqual(outcome("push", {}), [0, "ready=true\nattempt=2"]);
  assert.deepEqual(outcome("workflow_dispatch", {}), [0, "ready=true\nattempt=2"]);
  assert.deepEqual(outcome("workflow_dispatch", { GATE_STATUS: "held" }), [0, "status=held"]);
  assert.deepEqual(outcome("push", { GATE_STATUS: "" }), [0, "status=failed"]);
  for (const overtaken of [{ GATE_STATUS: "superseded" }, { SUPERSEDED: "true" }]) {
    assert.deepEqual(outcome("push", overtaken), [0, "status=superseded"], "the newer push publishes itself");
    assert.deepEqual(outcome("workflow_dispatch", overtaken), [1, "status=superseded"], "nothing else would publish");
  }
});

test("the publish job keeps its id, orders the contract and reports an accurate status", () => {
  assert.match(publishJob, /^\n  publish:\n    name: Publish qualified image\n    needs: image\n/, "release contracts check the job id and name");
  assert.match(publisher.slice(0, publisher.indexOf("\njobs:\n")), /\nconcurrency:\n  group: \$\{\{ inputs\.concurrency_group \}\}\n  cancel-in-progress: false\n(  #.*\n)?  queue: max\n/, "both jobs share one queue, and a late superseded run must not cancel the current one");
  assert.match(publisher, /value: \$\{\{ jobs\.publish\.outputs\.status \|\| jobs\.image\.outputs\.status \|\| 'failed' \}\}/);
  const steps = stepsOf(publishJob);
  const attempt = (image) => runScript(scriptOf(steps[0]), { IMAGE_ATTEMPT: image, GITHUB_RUN_ATTEMPT: "2" })[0];
  assert.deepEqual(["2", "1", ""].map(attempt), [0, 1, 1], "a partial re-run must not skip the gate");
  const order = [
    "id: current_main_late",
    'node -- "$MANIFEST_SCRIPT" prepare',
    'node -- "$CONTRACT_SCRIPT" create --output release-contract.json',
    "name: Store the release contract",
    'node -- "$MANIFEST_SCRIPT" advance',
    "id: outcome",
  ].map((marker) => publishJob.indexOf(marker));
  assert.ok(order[0] > 0);
  assert.deepEqual(order, [...order].sort((x, y) => x - y), "late main check, prepare, create, upload, advance, outcome");
  for (const step of steps.slice(steps.findIndex((s) => s.includes("id: release")), -1)) {
    assert.match(step, /steps\.current_main_late\.outputs\.superseded != 'true'/);
  }

  assert.match(steps.at(-1), /if: \$\{\{ always\(\) && !cancelled\(\) \}\}/);
  const report = (event, env) => runScript(scriptOf(steps.at(-1)), { GITHUB_EVENT_NAME: event, JOB_STATUS: "success", SUPERSEDED: "false", ADVANCE_OUTCOME: "skipped", UNCHANGED: "false", ...env });
  assert.deepEqual(report("push", { SUPERSEDED: "true" }), [0, "status=superseded"], "the newer push publishes itself");
  assert.deepEqual(report("workflow_dispatch", { SUPERSEDED: "true" }), [1, "status=superseded"], "nothing else would publish");
  assert.deepEqual(report("workflow_dispatch", { ADVANCE_OUTCOME: "success" }), [0, "status=published"]);
  assert.deepEqual(report("workflow_dispatch", { UNCHANGED: "true" }), [0, "status=published"]);
  assert.deepEqual(report("push", {}), [0, "status=failed"]);
  assert.deepEqual(report("push", { JOB_STATUS: "failure", ADVANCE_OUTCOME: "success" }), [0, "status=failed"], "a failed job is never reported as published");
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
