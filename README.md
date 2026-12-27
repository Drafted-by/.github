# Drafted-by/.github: shared delivery pieces

SHA-pinned composite actions and one reusable workflow shared by the private `Drafted-by/*` repositories.

> This repository is private. `Settings → Actions → General → Access` must stay on **Accessible from repositories in the Drafted-by organization** (`actions/permissions/access` = `organization`), or callers fail to resolve these references.

| Piece | Purpose | Guarantees |
| --- | --- | --- |
| `actions/start-check` | First step of `Check`. On `push` and `workflow_dispatch`, looks for proof that this exact Git tree already passed a pull request run (`tested-tree-<tree>` artifact), or that a rollback target is a qualified release. Otherwise checks out, proves that the commit is on `main`, installs pnpm, Node.js and the dependencies. | Any doubt, unknown tree or API failure answers `skip=false`: everything runs. |
| `actions/record-tested-tree` | Last step of `Check` in a pull request. | Records the tree for 30 days. |
| `actions/after-release` | One job after a publication: wait until the site serves the release, with a first purge as soon as its page and scripts answer, then purge the Cloudflare zone again, prove that the page is fresh, submit changed URLs to IndexNow. | Fails when the release never goes live, or when the purge is refused or without effect. When a newer release is already live, it stops waiting and purges at once; the newer release purges again in its own run. The first purge never fails the job. `already_served: true` skips the 30 s of confirmation for a caller whose own job has just seen the release live. `check_only` proves the token, zone, health endpoint and page without touching the cache. |
| `.github/workflows/publish-ghcr-manifest.yml` | Two jobs. `image`: authorize → immutable GHCR image → private package check → smoke of the exact digest; it runs the repository's code and cannot move `production`. `publish`: `prepare` → release contract → `advance` `production`; it needs no Docker and has no registry access. | The first step of `image` enforces `check_result`, `main`, the `AUTO_PUBLISH` HOLD and the current `main` HEAD. Waiting publications queue in order (`queue: max`), so a late superseded run never cancels the current one. Never rebuilds on rollback. `production` never moves before the contract is recorded in Git, as `refs/release-contracts/<run>-<attempt>`, and read back; the artifact of the same content is only a copy, and may be missing when GitHub refuses artifacts. `status` is `published`, `superseded`, `held` or `failed`; a superseded dispatch ends red, because no later run would publish. After a failure use **Re-run all jobs**: `publish` refuses the authorization of an earlier attempt, so a HOLD set since then still counts. `runs_on` and `publish_on` choose the machine of each job; `publish_on` follows `runs_on` when empty. |

Pin every reference to a **full commit SHA of `main`**, with the version in a comment. This repository has no branch protection: never use `@main`.

## Minimal caller

`.github/workflows/delivery.yml`, for a repository whose suite fits in one job:

```yaml
concurrency:
  group: delivery-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('{0}-{1}', github.event_name, github.run_id) }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  check:
    name: Check # required by branch protection
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    permissions:
      contents: read
      actions: read
    steps:
      - id: start
        uses: Drafted-by/.github/actions/start-check@<sha> # v2
        with:
          commit: ${{ inputs.commit }}
          image_repo: ghcr.io/drafted-by/<repo>
      - if: steps.start.outputs.skip != 'true'
        run: pnpm lint && pnpm typecheck && pnpm test
      - if: steps.start.outputs.skip != 'true' && github.event_name == 'pull_request'
        run: pnpm build
      - if: steps.start.outputs.skip != 'true' && github.event_name == 'pull_request'
        uses: Drafted-by/.github/actions/record-tested-tree@<sha> # v2
        with:
          tree: ${{ steps.start.outputs.tree }}

  publish:
    name: Publish qualified image
    needs: check
    if: ${{ !cancelled() && needs.check.result == 'success' && github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && inputs.publish_only) || (github.event_name == 'push' && vars.AUTO_PUBLISH == '1')) }}
    permissions:
      contents: write
      packages: write
    uses: Drafted-by/.github/.github/workflows/publish-ghcr-manifest.yml@<sha> # v2
    with:
      image_repo: ghcr.io/drafted-by/<repo>
      concurrency_group: <repo>-publisher
      check_result: ${{ needs.check.result }}
      commit: ${{ inputs.commit || '' }}
      publish_only: ${{ inputs.publish_only == true }}
      auto_publish: ${{ vars.AUTO_PUBLISH }}
      build_args: |
        NEXT_PUBLIC_POSTHOG_KEY=${{ vars.NEXT_PUBLIC_POSTHOG_KEY }}

  after-release:
    name: After release
    needs: publish
    if: ${{ !cancelled() && needs.publish.outputs.status == 'published' }}
    permissions:
      contents: read
    uses: ./.github/workflows/after-release.yml
    with:
      release: ${{ inputs.commit || github.sha }}
    secrets:
      CLOUDFLARE_CACHE_PURGE_TOKEN: ${{ secrets.CLOUDFLARE_CACHE_PURGE_TOKEN }}
```

Write every guard as `skip != 'true'`, never as `skip == 'false'`: a missing output must run the step.

A suite split into shards keeps its jobs: a `reuse` job (`if: github.event_name != 'pull_request'`, `setup: 'false'`) takes the decision, each shard calls `start-check` with `lookup: 'false'`, and `Check` aggregates them (see `Drafted-by/fixou`).

A job that needs the source but no dependency sets `install: 'false'`: the pnpm store is then neither restored nor saved. When the job runs its own `pnpm install` later, add `cache: 'true'`; that install must happen every time the job succeeds, because setup-node fails a job that has no store to save.

`.github/workflows/after-release.yml` replaces `indexnow.yml` and `purge-cloudflare.yml`:

```yaml
name: After release
on:
  workflow_call:
    inputs:
      release: { required: true, type: string }
    secrets:
      CLOUDFLARE_CACHE_PURGE_TOKEN: { required: true }
  schedule:
    - cron: '37 5 * * *' # IndexNow catch-up, once a day at most
  workflow_dispatch: # immediate purge
  pull_request:
    paths: [.github/workflows/after-release.yml]
permissions:
  contents: read
jobs:
  site:
    name: Purge and notify
    runs-on: ubuntu-24.04
    timeout-minutes: 25
    concurrency:
      group: after-release-${{ github.event_name }}
      cancel-in-progress: false
      queue: max # a cancelled run would make its release contract unusable
    steps:
      - uses: Drafted-by/.github/actions/after-release@<sha> # v2
        with:
          site: <id in scripts/indexnow-sites.json>
          page_url: https://<domain>/
          release: ${{ inputs.release }}
          purge: ${{ github.event_name != 'schedule' }}
          check_only: ${{ github.event_name == 'pull_request' }}
          cloudflare_token: ${{ secrets.CLOUDFLARE_CACHE_PURGE_TOKEN }}
          cloudflare_zone: ${{ vars.CLOUDFLARE_ZONE_ID }}
```

actionlint 1.7.12 does not know `queue` yet: copy `.github/actionlint.yaml`, which ignores that message only, and delete it once actionlint supports the key.

Call it from `delivery.yml` only when publishing is enough to deploy (the NAS poller watches `production`). When an operator deploys after `Delivery` has finished, start it on `workflow_run` instead, with the published source SHA as `release` and `wait_seconds: 1800`: the purge stays automatic, the wait stays bounded, and the run fails when the release never goes live.

## What the repository scripts must provide

- `scripts/release-manifest.mjs`: `lookup` (outputs `digest`, and optionally `superseded=true` when there is nothing to deploy), `prepare` (creates the manifest commit without moving `production`; outputs `commit`, and `unchanged=true` or `advance=false` when nothing changed), `advance` (re-checks the `main` HEAD and the parent, then moves `production` with `force: false`).
- `scripts/release-contract.mjs`: `create` runs in the job `publish` and must not require `production` to point to the manifest yet. Its provenance check must accept the job names `Publish qualified image` (inline publisher) and `Publish qualified image / Publish qualified image` (this workflow), and the events `push` and `workflow_dispatch`.
- `scripts/smoke-image.mjs`, `scripts/check-package-private.mjs` (optional: pass `check_private_script: ''`), and optionally `verify_build_env_script`, which reads `BUILD_ARGS`.
- A Sentry upload during the Docker build uses the named secret `sentry_auth_token`, mounted as the `SENTRY_AUTH_TOKEN` build secret.
- A Next.js site with Server Actions passes `server_actions_key`, mounted as the `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` build secret. Without a fixed key every build renames the actions, and a tab opened before a release can no longer send a form. The Dockerfile reads it with `RUN --mount=type=secret,id=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,env=NEXT_SERVER_ACTIONS_ENCRYPTION_KEY,required=true`, so a missing key stops the build instead of renaming every action silently. Next.js copies the key into `.next/server/server-reference-manifest.json`: keep the image private. One key per site, never changed without a reason: `openssl rand -base64 32`.

## Reading a release contract

`refs/release-contracts/<run id>-<run attempt>` points to a commit that holds `release-contract.json` alone and whose only parent is the manifest commit the contract names. The ref is created once and never moved by the publisher. Clones do not fetch it:

```bash
gh api "repos/Drafted-by/<repo>/git/ref/release-contracts/<run>-<attempt>" --jq .object.sha
gh api "repos/Drafted-by/<repo>/contents/release-contract.json?ref=<that sha>" -H 'Accept: application/vnd.github.raw+json'
```

The contract is a claim until the reader has checked the run, its jobs, the manifest and `production`, as for the artifact. Anyone who can push to the repository could write such a ref, as they could `production` itself.

## Choosing the machines

`runs_on` takes the job that runs the repository's code, `publish_on` the job that writes production. During a GitHub outage a caller passes `${{ vars.RUNNER_IMAGES || 'ubuntu-24.04' }}` and `${{ vars.RUNNER_DELIVERY || 'ubuntu-24.04' }}`; deleting the variables returns to GitHub. A machine that takes `publish_on` must never take pull request jobs.

## Rollback and HOLD

`AUTO_PUBLISH=1` lets a push to `main` publish; any other value is a HOLD. Unset it before dispatching a rollback: otherwise the next push to `main` publishes `main` again.

> **Residual risk of tree reuse**: someone with push access could upload a synthetic `tested-tree-<tree>` artifact from a pull request that changes `delivery.yml`. Keep branch protection on `main`, with `Check` required.
