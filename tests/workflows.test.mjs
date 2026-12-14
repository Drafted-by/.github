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

test("no workflow interpolates inputs directly inside run: shell blocks", () => {
  for (const file of workflowFiles) {
    const content = readFileSync(new URL(file, workflowsDir), "utf8");
    const lines = content.split("\n");
    let inRun = false;
    let runIndent = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const runMatch = line.match(/^(\s*)run:\s*\|?/);
      if (runMatch) {
        inRun = true;
        runIndent = runMatch[1].length;
        if (line.includes("${{ inputs.")) {
          assert.fail(`${file}:${i + 1}: direct inputs interpolation in run:`);
        }
        continue;
      }
      if (inRun) {
        if (line.trim() === "") continue;
        const indent = line.match(/^(\s*)/)[1].length;
        if (indent <= runIndent) {
          inRun = false;
        } else if (line.includes("${{ inputs.")) {
          assert.fail(`${file}:${i + 1}: direct inputs interpolation inside run: block`);
        }
      }
    }
  }
});

test("publish-ghcr-manifest enforces 3-step contract ordering, superseded exit, and AUTO_PUBLISH guard", () => {
  const pub = readFileSync(new URL("publish-ghcr-manifest.yml", workflowsDir), "utf8");
  const gateIdx = pub.indexOf("id: gate");
  const supersededIdx = pub.indexOf("id: current_main");
  const buildIdx = pub.indexOf("name: Build and publish the candidate");
  const prepareIdx = pub.indexOf("node -- \"$MANIFEST_SCRIPT\" prepare");
  const createIdx = pub.indexOf("node -- \"$CONTRACT_SCRIPT\" create --output release-contract.json");
  const uploadIdx = pub.indexOf("name: Store the release contract");
  const advanceIdx = pub.indexOf("node -- \"$MANIFEST_SCRIPT\" advance");

  assert.ok(gateIdx > 0, "missing gate step");
  assert.ok(supersededIdx > gateIdx, "current_main must follow gate");
  assert.ok(buildIdx > supersededIdx, "Docker build must follow superseded check");
  assert.ok(prepareIdx > buildIdx, "prepare must follow Docker build");
  assert.ok(createIdx > prepareIdx, "contract create must follow prepare");
  assert.ok(uploadIdx > createIdx, "contract upload must follow create");
  assert.ok(advanceIdx > uploadIdx, "production ref advance must follow contract upload");
  assert.match(pub, /AUTO_PUBLISH/);
  assert.match(pub, /::notice::Superseded:/);
});

test("indexnow-sync waits for live health endpoint before submitting URLs", () => {
  const idx = readFileSync(new URL("indexnow-sync.yml", workflowsDir), "utf8");
  const waitIdx = idx.indexOf("id: wait_health");
  const submitIdx = idx.indexOf("id: submit");
  assert.ok(waitIdx > 0, "missing wait_health step");
  assert.ok(submitIdx > waitIdx, "submit must follow wait_health");
  assert.match(idx, /HEALTH_URL/);
  assert.match(idx, /WAIT_FOR_SHA/);
});

test("reuse-tested-tree supports push/workflow_dispatch, rollback check, and fails closed", () => {
  const reuse = readFileSync(new URL("reuse-tested-tree.yml", workflowsDir), "utf8");
  assert.match(reuse, /TARGET_SHA: \$\{\{ inputs\.commit \|\| github\.sha \}\}/);
  assert.match(reuse, /contents\/releases\/\$TARGET_SHA\.json\?ref=\$PRODUCTION_REF/);
  assert.match(reuse, /\.event == "pull_request" and \.path == \$wf and \.conclusion == "success"/);
  assert.match(reuse, /skip=false/);
});
