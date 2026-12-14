import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const workflowsDir = new URL("../.github/workflows/", import.meta.url);
const workflowFiles = readdirSync(workflowsDir).filter((f) => f.endsWith(".yml")).sort();

test("all reusable workflows exist", () => {
  for (const name of ["reuse-tested-tree.yml", "indexnow-sync.yml", "publish-ghcr-manifest.yml"]) {
    assert.ok(workflowFiles.includes(name), `Missing required workflow: ${name}`);
  }
});

test("every uses: reference is pinned to a full 40-char commit SHA", () => {
  for (const file of workflowFiles) {
    const content = readFileSync(new URL(file, workflowsDir), "utf8");
    const matches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)];
    for (const [, ref] of matches) {
      assert.match(ref, /@[0-9a-f]{40}$/, `${file}: unpinned action reference ${ref}`);
    }
  }
});

test("no workflow interpolates any expression directly inside run: shell blocks", () => {
  for (const file of workflowFiles) {
    const content = readFileSync(new URL(file, workflowsDir), "utf8");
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

test("publish-ghcr-manifest enforces read-only gate, called job id publish, 3-step contract ordering, late superseded check, and accurate outcome status", () => {
  const pub = readFileSync(new URL("publish-ghcr-manifest.yml", workflowsDir), "utf8");
  assert.match(pub, /^  gate:\n/m, "missing separate read-only gate job");
  assert.match(pub, /^  publish:\n    name: Publish qualified image\n    needs: gate\n/m, "called job id must stay publish and depend on gate");
  assert.match(pub, /check_result:/, "must require check_result input");
  assert.match(pub, /JOB_STATUS: \$\{\{ job\.status \}\}/, "outcome step must inspect job.status");
  assert.match(pub, /status=failed/, "outcome step must emit failed on job failure");
  assert.match(pub, /Rollback requires a previously qualified image/, "must refuse rollback rebuild");

  const gateIdx = pub.indexOf("  gate:");
  const publishIdx = pub.indexOf("  publish:");
  const buildIdx = pub.indexOf("name: Build and publish the candidate");
  const lateCheckIdx = pub.indexOf("id: current_main_late");
  const prepareIdx = pub.indexOf("node -- \"$MANIFEST_SCRIPT\" prepare");
  const createIdx = pub.indexOf("node -- \"$CONTRACT_SCRIPT\" create --output release-contract.json");
  const uploadIdx = pub.indexOf("name: Store the release contract");
  const advanceIdx = pub.indexOf("node -- \"$MANIFEST_SCRIPT\" advance");

  assert.ok(gateIdx > 0 && publishIdx > gateIdx, "gate must precede publish");
  assert.ok(buildIdx > publishIdx, "Docker build must be in publish");
  assert.ok(lateCheckIdx > buildIdx, "late superseded check must follow Docker build");
  assert.ok(prepareIdx > lateCheckIdx, "prepare must follow late superseded check");
  assert.ok(createIdx > prepareIdx, "contract create must follow prepare");
  assert.ok(uploadIdx > createIdx, "contract upload must follow create");
  assert.ok(advanceIdx > uploadIdx, "production ref advance must follow contract upload");

  const buildArgsIdx = pub.indexOf("${{ inputs.build_args }}");
  const sourceCommitIdx = pub.indexOf("SOURCE_COMMIT=${{ env.RELEASE_SHA }}");
  assert.ok(sourceCommitIdx > buildArgsIdx, "SOURCE_COMMIT must follow inputs.build_args");
});

test("indexnow-sync enforces main-only non-PR notify gate and health wait before submit", () => {
  const idx = readFileSync(new URL("indexnow-sync.yml", workflowsDir), "utf8");
  assert.match(idx, /inputs\.run_notify && github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/);
  const waitIdx = idx.indexOf("id: wait_health");
  const submitIdx = idx.indexOf("id: submit");
  assert.ok(waitIdx > 0 && submitIdx > waitIdx, "submit must follow wait_health");
  assert.match(idx, /steps\.wait_health\.outputs\.ready == 'true'/);
  assert.match(idx, /__\$\{\{ inputs\.site \}\}__/);
});

test("reuse-tested-tree supports push/workflow_dispatch, rollback check, and fails closed with lookup-error warning", () => {
  const reuse = readFileSync(new URL("reuse-tested-tree.yml", workflowsDir), "utf8");
  assert.match(reuse, /TARGET_SHA: \$\{\{ inputs\.commit \|\| github\.sha \}\}/);
  assert.match(reuse, /contents\/releases\/\$TARGET_SHA\.json\?ref=\$PRODUCTION_REF/);
  assert.match(reuse, /\.event == "pull_request" and \.path == \$wf and \.conclusion == "success"/);
  assert.match(reuse, /reason=lookup-error/);
  assert.match(reuse, /skip=false/);
});
