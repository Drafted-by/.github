import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const actions = fileURLToPath(new URL("../actions/", import.meta.url));
const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const NEW = "c".repeat(40);
const TREE = "d".repeat(40);

// Runs an action script with stubbed gh, curl and sleep. A stub is the body of a bash script.
function run(script, { env = {}, stubs = {}, args = [], cwd } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "action-"));
  try {
    for (const [name, body] of Object.entries({ sleep: "exit 0", ...stubs })) {
      writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    for (const file of ["output", "summary", "calls"]) writeFileSync(join(dir, file), "");
    const result = spawnSync("bash", [join(actions, script), ...args], {
      cwd,
      encoding: "utf8",
      timeout: 30000,
      env: {
        PATH: `${dir}:${process.env.PATH}`, HOME: dir, CALLS: join(dir, "calls"), STATE: dir,
        GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: join(dir, "summary"),
        GITHUB_REPOSITORY: "Drafted-by/example", GITHUB_REPOSITORY_ID: "42", GITHUB_RUN_ID: "7", ...env,
      },
    });
    const read = (file) => readFileSync(join(dir, file), "utf8");
    const output = Object.fromEntries(read("output").trim().split("\n").filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
    return { status: result.status, log: result.stdout + result.stderr, output, calls: read("calls") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// gh stub answering from a route table; an unknown route fails like an API error.
const gh = (routes) => [
  'path="$2"',
  "case \"$path\" in",
  ...Object.entries(routes).map(([route, body]) => `"repos/Drafted-by/example/${route}") printf '%s' '${JSON.stringify(body)}' ;;`),
  "*) echo '{\"message\":\"Not Found\"}'; exit 1 ;;",
  "esac",
].join("\n");

const lookup = (routes, env = {}) => run("start-check/find-tested-tree.sh", {
  stubs: { gh: gh(routes) },
  env: {
    GITHUB_EVENT_NAME: "push", TARGET_SHA: SHA, ROLLBACK: "false", IMAGE_REPO: "ghcr.io/drafted-by/example",
    WORKFLOW_PATH: ".github/workflows/delivery.yml", PRODUCTION_REF: "production", ...env,
  },
});
const testedRoutes = ({ artifact = {}, prRun = {} } = {}) => ({
  [`git/commits/${SHA}`]: { tree: { sha: TREE } },
  [`actions/artifacts?name=tested-tree-${TREE}&per_page=100`]: {
    artifacts: [{ expired: false, workflow_run: { id: 9, head_repository_id: 42 }, ...artifact }],
  },
  "actions/runs/9": { event: "pull_request", path: ".github/workflows/delivery.yml", conclusion: "success", ...prRun },
});

test("a push reuses the successful pull request run of the exact tree", () => {
  const { status, output } = lookup(testedRoutes());
  assert.equal(status, 0);
  assert.deepEqual(output, { skip: "true", reason: "pr-tree-reused" });
});

test("an unproven tree runs the full verification", () => {
  const cases = {
    "failed run": testedRoutes({ prRun: { conclusion: "failure" } }),
    "run in progress": testedRoutes({ prRun: { conclusion: null } }),
    "push run": testedRoutes({ prRun: { event: "push" } }),
    "other workflow": testedRoutes({ prRun: { path: ".github/workflows/other.yml" } }),
    "expired artifact": testedRoutes({ artifact: { expired: true } }),
    "foreign repository": testedRoutes({ artifact: { workflow_run: { id: 9, head_repository_id: 1 } } }),
  };
  for (const [name, routes] of Object.entries(cases)) {
    const { status, output } = lookup(routes);
    assert.equal(status, 0, name);
    assert.deepEqual(output, { skip: "false", reason: "no-match" }, name);
  }
});

test("an API failure at any point runs the full verification", () => {
  for (const missing of Object.keys(testedRoutes())) {
    const routes = testedRoutes();
    delete routes[missing];
    const { status, output, log } = lookup(routes);
    assert.equal(status, 0, missing);
    assert.deepEqual(output, { skip: "false", reason: "lookup-error" }, missing);
    assert.match(log, /::warning::/, missing);
  }
  assert.equal(lookup(testedRoutes(), { TARGET_SHA: "main" }).output.skip, "false");
});

test("a dispatch must target a commit of main", () => {
  const env = { GITHUB_EVENT_NAME: "workflow_dispatch" };
  const withStatus = (status) => ({ ...testedRoutes(), [`compare/${SHA}...main`]: { status } });
  assert.equal(lookup(withStatus("identical"), env).output.reason, "pr-tree-reused");
  assert.equal(lookup(withStatus("ahead"), env).output.reason, "pr-tree-reused");
  assert.deepEqual(lookup(withStatus("diverged"), env).output, { skip: "false", reason: "not-on-main" });
  assert.deepEqual(lookup(testedRoutes(), env).output, { skip: "false", reason: "lookup-error" });
});

test("a rollback needs the qualified record of this source and image", () => {
  const env = { GITHUB_EVENT_NAME: "workflow_dispatch", ROLLBACK: "true" };
  const record = { source: SHA, image: "ghcr.io/drafted-by/example", digest: `sha256:${"e".repeat(64)}` };
  const routes = (value) => ({
    ...testedRoutes(),
    [`compare/${SHA}...main`]: { status: "ahead" },
    [`contents/releases/${SHA}.json?ref=production`]: { content: Buffer.from(JSON.stringify(value)).toString("base64") },
  });
  assert.deepEqual(lookup(routes(record), env).output, { skip: "true", reason: "rollback-qualified" });
  for (const delta of [{ source: OLD }, { image: "ghcr.io/attacker/example" }, { digest: "latest" }]) {
    assert.deepEqual(lookup(routes({ ...record, ...delta }), env).output, { skip: "false", reason: "no-match" });
  }
  assert.equal(lookup(routes(record), { ...env, IMAGE_REPO: "" }).output.skip, "false");
  assert.equal(lookup({ ...testedRoutes(), [`compare/${SHA}...main`]: { status: "ahead" } }, env).output.skip, "false");
});

// Runs describe-source.sh in a repository whose origin/main is the first commit and HEAD the last one.
function describe(event, commits) {
  const dir = mkdtempSync(join(tmpdir(), "repo-"));
  try {
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    for (let i = 0; i < commits; i++) {
      writeFileSync(join(dir, "app.ts"), `${i}`);
      git("add", "-A"); git("commit", "-qm", `commit ${i}`);
      if (i === 0) git("update-ref", "refs/remotes/origin/main", "HEAD");
    }
    return { ...run("start-check/describe-source.sh", { cwd: dir, env: { GITHUB_EVENT_NAME: event } }), tree: git("rev-parse", "HEAD^{tree}") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("outside pull requests, a commit that is not on main is refused", () => {
  for (const [event, commits] of [["push", 1], ["workflow_dispatch", 1], ["pull_request", 2]]) {
    const { status, output, tree } = describe(event, commits);
    assert.equal(status, 0, event);
    assert.deepEqual(output, { tree }, event);
  }
  for (const event of ["push", "workflow_dispatch"]) {
    const { status, output, log } = describe(event, 2);
    assert.equal(status, 1, event);
    assert.deepEqual(output, {}, event);
    assert.match(log, /does not belong to main/);
  }
});

// curl stub for /api/health: serves one release per call, then repeats the last one.
const health = (...releases) => `
n=$(( $(cat "$STATE/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/n"
set -- ${releases.map((r) => r || "-").join(" ")}
[ "$n" -le "$#" ] || n=$#
[ "\${!n}" != "-" ] || exit 22
printf '{"status":"ok","release":"%s"}' "\${!n}"`;
const wait = (releases, { env = {}, routes = {} } = {}) => run("after-release/wait-for-release.sh", {
  stubs: { curl: health(...releases), gh: `echo "$2" >> "$CALLS"\n${Object.entries(routes).map(([route, status]) => `[ "$2" != "repos/Drafted-by/example/${route}" ] || { echo ${status}; exit 0; }`).join("\n")}\nexit 1` },
  env: { PAGE_URL: "https://example.com/fr", RELEASE_SHA: SHA, ROLLBACK: "false", WAIT_SECONDS: "2", ...env },
});

test("the wait ends when the release is served three times in a row", () => {
  const { status, log } = wait([OLD, null, SHA, OLD, SHA, SHA, SHA], { env: { WAIT_SECONDS: "20" }, routes: { [`compare/${SHA}...${OLD}`]: "behind" } });
  assert.equal(status, 0, log);
  assert.match(log, /https:\/\/example\.com\/api\/health serves a{40}/);
});

test("a release the caller already saw live needs one reading, and still has to be served", () => {
  const env = { ALREADY_SERVED: "true" };
  const routes = { [`compare/${SHA}...${OLD}`]: "behind" };
  const { status, log } = wait([SHA, OLD], { env, routes });
  assert.equal(status, 0, log);
  assert.match(log, /serves a{40} \(1 in a row\)/);
  for (const releases of [[OLD], [null]]) assert.equal(wait(releases, { env, routes }).status, 1);
  assert.equal(wait([SHA, OLD], { routes }).status, 1, "one reading is not enough by default");
});

test("the wait fails when the release never goes live", () => {
  for (const releases of [[OLD], [null]]) {
    const { status, log } = wait(releases, { routes: { [`compare/${SHA}...${OLD}`]: "behind" } });
    assert.equal(status, 1);
    assert.match(log, /::error::.*NOT purged/);
  }
});

test("a newer live release ends the wait at once, an older intermediate one does not", () => {
  const newer = wait([OLD, NEW], { env: { WAIT_SECONDS: "20" }, routes: { [`compare/${SHA}...${OLD}`]: "behind", [`compare/${SHA}...${NEW}`]: "ahead" } });
  assert.equal(newer.status, 0, newer.log);
  assert.match(newer.log, /::notice::.*newer than/);
  assert.equal(wait([OLD], { routes: { [`compare/${SHA}...${OLD}`]: "behind" } }).status, 1);
});

test("a rollback does not mistake the release it replaces for a newer one", () => {
  const routes = { [`compare/${SHA}...${NEW}`]: "ahead" };
  assert.equal(wait([NEW], { env: { ROLLBACK: "true" }, routes }).status, 1);
  assert.equal(wait([NEW, NEW, SHA, SHA, SHA], { env: { ROLLBACK: "true", WAIT_SECONDS: "20" }, routes }).status, 0);
});

// curl stub: Cloudflare API on -X POST, the health endpoint, then the page headers.
const site = ({ accepted = true, code = 200, status = "MISS", age = "" } = {}) => `
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  *api.cloudflare.com*) cat > "$STATE/stdin"; grep -q 'Bearer token-value' "$STATE/stdin" || exit 1; printf '{"success":${accepted},"errors":[]}' ;;
  */api/health*) printf '{"release":"${SHA}"}' ;;
  *) printf 'HTTP/2 ${code} \\r\\n${status ? `cf-cache-status: ${status}\\r\\n` : ""}${age ? `age: ${age}\\r\\n` : ""}\\r\\n' ;;
esac`;
const purge = (options, args = [], env = {}) => run("after-release/purge.sh", {
  args, stubs: { curl: site(options) },
  env: { PAGE_URL: "https://example.com/fr", CF_TOKEN: "token-value", CF_ZONE: "zone", ...env },
});

test("the purge covers the whole zone, and its token never reaches a command line or the log", () => {
  const { status, log, calls } = purge({ status: "HIT", age: "1" });
  assert.equal(status, 0, log);
  assert.match(calls, /\{"purge_everything":true\}/);
  assert.doesNotMatch(calls + log, /token-value/);
});

test("the purge fails when the configuration, Cloudflare or the page contradicts it", () => {
  assert.match(purge({}, [], { CF_TOKEN: "" }).log, /NOT purged/);
  for (const [options, env] of [
    [{}, { CF_TOKEN: "" }], [{}, { CF_ZONE: "" }], [{ accepted: false }], [{ code: 503 }],
    [{ status: "" }], [{ status: "STALE" }], [{ status: "UPDATING" }], [{ status: "HIT", age: "3600" }], [{ status: "HIT" }],
  ]) assert.equal(purge(options, [], env).status, 1, JSON.stringify([options, env]));
});

// The wait with the early purge: one health answer per reading, a page with one script and one style.
const early = ({ releases = [OLD, SHA], broken = "none", page = 200, accepted = true, flaky = false, slow = false, turn = false, env = {} } = {}) => run("after-release/wait-for-release.sh", {
  stubs: {
    gh: "echo behind",
    curl: `
url="\${!#}"
case "$*" in
  */api/health*) echo health >> "$CALLS"; ${turn ? health(...Array(60).fill([SHA, OLD]).flat()) : health(...releases)} ;;
  *api.cloudflare.com*) echo "purge $*" >> "$CALLS"; cat > "$STATE/stdin"; grep -q 'Bearer token-value' "$STATE/stdin" || exit 1; ${slow ? "/bin/sleep 4;" : ""} printf '{"success":${accepted}}' ;;
  *) echo "read $url" >> "$CALLS"
     case "$url" in
       *${broken}*) exit 22 ;;
       ${flaky ? `*b.js*) if [ ! -e "$STATE/seen" ]; then touch "$STATE/seen"; exit 22; fi ;;` : ""}
       *.js*|*.css*) ;;
       *) printf '<link href="/_next/static/a.css?dpl=1&amp;x=2"><script src="/_next/static/b.js"></script><script src="https://other.example/c.js"></script><a href="/fr">x</a>\\n${page}' ;;
     esac ;;
esac`,
  },
  env: { PAGE_URL: "https://example.com/fr", RELEASE_SHA: SHA, ROLLBACK: "false", WAIT_SECONDS: "20", FIRST_PURGE: "true", CF_TOKEN: "token-value", CF_ZONE: "zone", ...env },
});
const purges = (calls) => calls.split("\n").filter((line) => line.startsWith("purge")).length;

test("the cache is purged once at the first reading of the release, before the wait goes on", () => {
  const { status, log, calls } = early();
  assert.equal(status, 0, log);
  assert.equal(purges(calls), 1, calls);
  const lines = calls.trim().split("\n");
  assert.deepEqual(lines.slice(0, 2), ["health", "health"], "nothing is purged while the old release answers");
  assert.ok(lines.findIndex((l) => l.startsWith("purge")) < lines.indexOf("health", 2), calls);
  assert.match(calls, /read https:\/\/example\.com\/_next\/static\/a\.css\?dpl=1&x=2&probe=/);
  assert.match(calls, /read https:\/\/example\.com\/_next\/static\/b\.js\?probe=/);
  assert.doesNotMatch(calls, /other\.example/);
  assert.doesNotMatch(calls + log, /token-value/);
});

test("a release whose page or scripts do not answer purges nothing early, and the wait still ends", () => {
  for (const options of [{ page: 503 }, { page: 308 }, { broken: "b.js" }, { broken: "a.css" }]) {
    const { status, log, calls } = early(options);
    assert.equal(status, 0, log);
    assert.equal(purges(calls), 0, JSON.stringify(options));
    assert.match(log, /Early purge skipped/);
  }
  const refused = early({ accepted: false });
  assert.equal(refused.status, 0, refused.log);
  assert.match(refused.log, /::warning::Cloudflare refused the early purge/);
  const noToken = early({ env: { CF_TOKEN: "" } });
  assert.equal(noToken.status, 0, "the full purge is the one that reports a missing token");
  assert.equal(purges(noToken.calls), 0);
  assert.equal(purges(early({ env: { FIRST_PURGE: "false" } }).calls), 0);
  assert.equal(purges(early({ releases: [OLD], env: { WAIT_SECONDS: "2" } }).calls), 0);
});

test("the early purge is tried again until the scripts answer, and never twice once done", () => {
  // b.js answers 404 at the first reading only
  const { status, log, calls } = early({ flaky: true });
  assert.equal(status, 0, log);
  assert.match(log, /Early purge skipped/);
  assert.equal(purges(calls), 1, calls);
});

test("two containers answering in turn: one early purge, and the failure says that the final one is missing", () => {
  const { status, log, calls } = early({ releases: [SHA, OLD, SHA, OLD], env: { WAIT_SECONDS: "2" }, turn: true });
  assert.equal(status, 1);
  assert.equal(purges(calls), 1, calls);
  assert.match(log, /only the early purge was done, the final purge was NOT/);
});

test("the time of the early purge is given back to the wait", () => {
  const { status, log } = early({ releases: [SHA], slow: true, env: { WAIT_SECONDS: "2" } });
  assert.equal(status, 0, log);
});

test("GitHub is not asked again at every reading when it does not answer", () => {
  const { calls } = run("after-release/wait-for-release.sh", {
    stubs: { curl: health(OLD), gh: `echo asked >> "$CALLS"; exit 1`, sleep: "/bin/sleep 0.2" },
    env: { PAGE_URL: "https://example.com/fr", RELEASE_SHA: SHA, ROLLBACK: "false", WAIT_SECONDS: "3" },
  });
  assert.equal(calls.trim().split("\n").length, 1);
});

test("the action hands the early purge its switch and its token, and the wait reads every 3 seconds", () => {
  const step = readFileSync(join(actions, "after-release/action.yml"), "utf8").split("- name: ").find((s) => s.startsWith("Wait until"));
  assert.match(step, /FIRST_PURGE: \$\{\{ inputs\.purge == 'true' && inputs\.already_served != 'true' \}\}/);
  assert.match(step, /CF_TOKEN: \$\{\{ inputs\.cloudflare_token \}\}/);
  assert.match(step, /CF_ZONE: \$\{\{ inputs\.cloudflare_zone \}\}/);
  assert.match(readFileSync(join(actions, "after-release/wait-for-release.sh"), "utf8"), /seen="\$live"\n {2}sleep 3\n/);
});

test("the configuration check proves the same things without purging the zone", () => {
  const { status, log, calls } = purge({ status: "HIT", age: "3600" }, ["check"]);
  assert.equal(status, 0, log);
  assert.doesNotMatch(calls, /purge_everything/);
  assert.match(calls, /https:\/\/example\.com\/\.well-known\/ci-configuration-check/);
  for (const [options, env] of [[{}, { CF_TOKEN: "" }], [{ accepted: false }], [{ code: 403 }], [{ status: "" }]]) {
    assert.equal(purge(options, ["check"], env).status, 1, JSON.stringify([options, env]));
  }
});
