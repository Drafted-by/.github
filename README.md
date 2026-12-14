# Drafted-by/.github — Reusable Delivery Workflows

Organization-wide, SHA-pinned reusable GitHub Actions workflows (`workflow_call`) shared across `Drafted-by/*` private repositories.

> **Org Access Requirement**: This repository is private with `actions/permissions/access` set to `organization` (`PUT /repos/Drafted-by/.github/actions/permissions/access` with `access_level=organization`). If a sibling repository fails to resolve a reusable workflow, verify **Settings → Actions → General → Access** is set to **Accessible from repositories in the Drafted-by organization**.

## Workflows

| Workflow | Purpose | Key Guarantees |
| --- | --- | --- |
| `reuse-tested-tree.yml` | Skip `Verify` & `Tests` on `push` / `workflow_dispatch` when the exact Git tree already passed a same-repo PR `delivery.yml` run, or on rollback to a qualified `production:releases/<sha>.json` record. | Fails closed (`skip=false`) on unseen trees, expired artifacts, failed/cancelled PR runs, or API errors (emits `::warning::` and `reason=lookup-error`). |
| `publish-ghcr-manifest.yml` | Immutable GHCR build/push + private package check + isolated smoke + 3-step contract ordering (`prepare` → `create/upload release-contract` → `advance` `production`). | Read-only `gate` job runs outside publisher concurrency (held/superseded pushes never cancel pending deploys or receive write tokens). Requires `check_result == success`. Never rebuilds on rollback. Never advances `production` before contract upload succeeds. Exits cleanly (`status=superseded`) if `main` moves ahead before or during build. Enforces `AUTO_PUBLISH=1` HOLD guard on `push`. |
| `indexnow-sync.yml` | Post-release & scheduled IndexNow sitemap sync. | Gated to non-PR `refs/heads/main`. Polls live `/api/health` until the target SHA is served (or skips cleanly on timeout so the next hourly run retries) before submitting URLs. |

## Required Caller Job Permissions & Naming

Called workflows cannot elevate permissions above the caller job. Every caller MUST declare:

| Reusable Workflow | Caller Job Permissions | Naming / Contract Notes |
| --- | --- | --- |
| `reuse-tested-tree.yml` | `contents: read`, `actions: read` | Keep `Check` job name unchanged for branch protection. |
| `publish-ghcr-manifest.yml` | `contents: write`, `packages: write` | Caller job MUST have `needs: check`, `if: ${{ !cancelled() && needs.check.result == 'success' }}`, `name: Publish qualified image`, and pass `check_result: ${{ needs.check.result }}`. Called job id stays `publish` (`GITHUB_JOB` check); GitHub Actions names the job `Publish qualified image / Publish qualified image`. |
| `indexnow-sync.yml` | `contents: read` | Pass `run_validate: ${{ github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch' }}` and `run_notify: ${{ github.event_name != 'workflow_run' || (github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event != 'pull_request') }}`. |

> **Residual Risk Note (`reuse-tested-tree.yml`)**: A collaborator with push access who opens a same-repo PR modifying `delivery.yml` could upload a synthetic `tested-tree-<tree>` artifact if the PR passes. This only matters if `main` allows merging without branch protection requiring `Check` and review; keep branch protection enforced on `main`.

## Pinning Policy

Always pin callers to a **full 40-character commit SHA** of `Drafted-by/.github` (never `@main`), with a comment noting the release tag (e.g. `# v1`):

```yaml
uses: Drafted-by/.github/.github/workflows/reuse-tested-tree.yml@<40-char-sha> # v1
```

## 1-Page Adoption Guide for Sibling Repositories

1. **Split `scripts/release-manifest.mjs` into `lookup`, `prepare`, and `advance`**:
   - `prepare`: validates `main` HEAD (unless `ROLLBACK=true`), creates the manifest Git commit (parented on current `production` HEAD) **without** updating `refs/heads/production`, and writes `commit=<sha>` and `unchanged=true|false` to `$GITHUB_OUTPUT`.
   - `advance`: re-checks `main` HEAD (unless `ROLLBACK=true`), verifies `MANIFEST_SHA` is parented on current `production` HEAD, and updates `refs/heads/production` (`force: false`).
2. **Update `scripts/release-contract.mjs`**:
   - During `create`, verify `release.json`, `compose.yaml`, and source ancestry against `MANIFEST_SHA` without requiring `refs/heads/production` to point to `MANIFEST_SHA` yet (since `advance` runs after artifact upload).
   - In `validateProvenance`, accept `Publish qualified image / Publish qualified image` alongside `Publish qualified image`, and accept `event` in `["workflow_dispatch", "push"]` when `AUTO_PUBLISH=1` is used.
3. **Move public build-arg validation into `scripts/verify-build-env.mjs`** (reads `process.env.BUILD_ARGS` newline-separated `KEY=VALUE` pairs).
4. **Wire `.github/workflows/delivery.yml`**:
   - Keep `concurrency` PR-only at top level (`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`).
   - Replace inline `reuse` job with `uses: Drafted-by/.github/.github/workflows/reuse-tested-tree.yml@<sha> # v1` (`permissions: { contents: read, actions: read }`).
   - Keep `Verify`, `Tests`, and required `Check` job names intact for branch protection.
   - Replace inline `publish` job with `uses: Drafted-by/.github/.github/workflows/publish-ghcr-manifest.yml@<sha> # v1` with `needs: check`, `if: ${{ !cancelled() && needs.check.result == 'success' && github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && inputs.publish_only) || (github.event_name == 'push' && vars.AUTO_PUBLISH == '1')) }}`, `permissions: { contents: write, packages: write }`, and `check_result: ${{ needs.check.result }}`.
5. **Wire `.github/workflows/indexnow.yml`**:
   - Keep `schedule`, `workflow_run` (`Delivery`), `workflow_dispatch`, and `pull_request` triggers.
   - Call `uses: Drafted-by/.github/.github/workflows/indexnow-sync.yml@<sha> # v1` with `health_url: https://<domain>/api/health`, `wait_for_sha: ${{ github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || '' }}`, `run_validate`, and `run_notify`.
6. **Opt in to auto-publish (optional)**:
   - Set repository variable `AUTO_PUBLISH=1` (`gh variable set AUTO_PUBLISH --body 1 -R Drafted-by/<repo>`) when ready for `push` to `main` to publish automatically. Unset or set to `0` to reinstate a HOLD without changing workflow files.
