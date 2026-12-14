# Drafted-by/.github — Reusable Delivery Workflows

Organization-wide, SHA-pinned reusable GitHub Actions workflows (`workflow_call`) shared across `Drafted-by/*` private repositories.

> **Org Access Requirement**: This repository is private with `actions/permissions/access` set to `organization` (`PUT /repos/Drafted-by/.github/actions/permissions/access` with `access_level=organization`). If a sibling repository fails to resolve a reusable workflow, verify **Settings → Actions → General → Access** is set to **Accessible from repositories in the Drafted-by organization**.

## Workflows

| Workflow | Purpose | Key Guarantees |
| --- | --- | --- |
| `reuse-tested-tree.yml` | Skip `Verify` & `Tests` on `push` / `workflow_dispatch` when the exact Git tree already passed a same-repo PR `delivery.yml` run, or on rollback to a qualified `production:releases/<sha>.json` record. | Fails closed (`skip=false`) on unseen trees, expired artifacts, failed/cancelled PR runs, or API errors. |
| `publish-ghcr-manifest.yml` | Immutable GHCR build/push + private package check + isolated smoke + 3-step contract ordering (`prepare` → `create/upload release-contract` → `advance` `production`). | Never advances `production` before the release contract artifact is uploaded. Exits cleanly (`status=superseded`) when `main` moved ahead before build. Enforces `AUTO_PUBLISH=1` HOLD guard on `push`. |
| `indexnow-sync.yml` | Post-release & scheduled IndexNow sitemap sync. | Polls live `/api/health` until the target SHA is served (or skips cleanly on timeout so the next hourly run retries) before submitting URLs. |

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
   - In `validateProvenance`, accept `Publish qualified image / Publish qualified image` (reusable workflow job name) alongside `Publish qualified image`, and accept `event` in `["workflow_dispatch", "push"]` when `AUTO_PUBLISH=1` is used.
3. **Move public build-arg validation into `scripts/verify-build-env.mjs`** (reads `process.env.BUILD_ARGS` newline-separated `KEY=VALUE` pairs).
4. **Wire `.github/workflows/delivery.yml`**:
   - Keep `concurrency` PR-only at top level (`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`).
   - Replace inline `reuse` job with `uses: Drafted-by/.github/.github/workflows/reuse-tested-tree.yml@<sha> # v1`.
   - Keep `Verify`, `Tests`, and required `Check` job names intact for branch protection.
   - Replace inline `publish` job with `uses: Drafted-by/.github/.github/workflows/publish-ghcr-manifest.yml@<sha> # v1`, passing `auto_publish: ${{ vars.AUTO_PUBLISH }}`, `publish_only: ${{ inputs.publish_only == true }}`, `image_repo`, `concurrency_group`, and `build_args`.
5. **Wire `.github/workflows/indexnow.yml`**:
   - Keep `schedule`, `workflow_run` (`Delivery`), `workflow_dispatch`, and `pull_request` triggers.
   - Call `uses: Drafted-by/.github/.github/workflows/indexnow-sync.yml@<sha> # v1` with `health_url: https://<domain>/api/health` and `wait_for_sha: ${{ github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || '' }}`.
6. **Opt in to auto-publish (optional)**:
   - Set repository variable `AUTO_PUBLISH=1` (`gh variable set AUTO_PUBLISH --body 1 -R Drafted-by/<repo>`) when ready for `push` to `main` to publish automatically. Unset or set to `0` to reinstate a HOLD without changing workflow files.
