# VenusPilot Master Thermostat — Git Way of Working & Release Process

This repository controls heating and cooling devices in a live Homey Pro smart home. The Git workflow is intentionally **KISS** (simple enough for solo maintainers and community contributors alike, strict enough that untested experiments never land on a live Homey Pro).

## 1. Branching Model

We use two permanent branches (`main` and `develop`) plus short-lived topic branches (and community Pull Requests targeting `develop`; see [CONTRIBUTING.md](../CONTRIBUTING.md)):

```mermaid
flowchart LR
    D1["develop (next work)"] --> F1["feat/my-change or fix/bug"]
    F1 -->|"CI green + PR merge"| D2["develop"]
    D2 -->|"bump version + merge"| M1["main (tag v1.0.0-rc.1)"]
    M1 -.->|"install pinned tag"| P["Homey Pro"]
    M1 -->|"urgent live bug only"| H1["hotfix/urgent-fix"]
    H1 -->|"merge + tag"| M2["main (tag v1.0.1)"]
    H1 -->|"merge back"| D3["develop"]
```

| Branch | Purpose | Installed on Homey? | Direct commits allowed? |
| :--- | :--- | :---: | :--- |
| **`main`** | Always installable and `homey app validate`-clean. Holds the latest Release Candidate (`vX.Y.Z-rc.x`) or stable release (`vX.Y.Z`). | Yes (via Git tags) | Only release/merge commits; never untested experiments |
| **`develop`** | Default integration branch for upcoming features, refactors, and field-test tuning. | Only intentionally during testing (`homey app run`) | Small verified fixes OK; prefer topic branches for multi-commit work |
| **`feat/<topic>`** | New feature or enhancement branched off `develop`. Deleted after merge. | No | Yes |
| **`fix/<topic>`** | Non-urgent bug fix branched off `develop`. Deleted after merge. | No | Yes |
| **`hotfix/<topic>`** | Urgent fix for a bug discovered on a live Homey Pro when `develop` contains unrelated changes. Branched off `main`, merged into **both** `main` and `develop`. | After merge & tag on `main` | Yes |

> **Why not full GitFlow?** Heavyweight `release/*` branches, separate `support/*` branches, and automated release bots add ceremony without safety value for a focused Homey app repository. `main` + `develop` + annotated tags gives clean separation between "running on the house" and "work in progress" with minimal overhead.

---

## 2. Versioning & Release Candidate Lifecycle

VenusPilot Master Thermostat follows **Semantic Versioning (SemVer)** for Git tags and strict 3-part `X.Y.Z` SemVer for Homey & npm manifests.

> **Homey CLI constraint:** `homey app validate` (`homey-lib`) explicitly forbids pre-release suffixes (such as `-rc.1`) in `app.json`. Therefore, Release Candidates keep the target `X.Y.Z` in the manifest files while the **Git tag** carries the `-rc.x` suffix.

Keep the `version` field strictly identical across all four files:
- `.homeycompose/app.json` (source of truth for Homey Compose)
- `app.json` (regenerated via `homey app build`)
- `package.json`
- `package-lock.json`

| Stage | Git Tag (SemVer) | Manifest / npm `version` | Meaning |
| :--- | :--- | :--- | :--- |
| **Release Candidate** | `v1.1.0-rc.1`, `v1.1.0-rc.2`, … | `1.1.0` | Feature-complete and CI-verified, undergoing live testing on Homey Pro before finalizing. |
| **Stable Release** | `v1.0.0`, `v1.1.0`, … | `1.0.0`, `1.1.0`, … | Field-proven release validated against `homey app validate` (`publish` level). |
| **Patch Release** | `v1.0.1`, `v1.0.2`, … | `1.0.1`, `1.0.2`, … | Backwards-compatible bug fixes, safety hardening, or translation/doc fixes. |
| **Minor Release** | `v1.1.0`, `v1.2.0`, … | `1.1.0`, `1.2.0`, … | Backwards-compatible new features, Flow cards, or optional device settings. |
| **Major Release** | `v2.0.0` | `2.0.0` | Breaking capability, Flow card, driver, or compatibility changes. |

### Criteria to Promote an RC (`vX.Y.Z-rc.x`) to Stable (`vX.Y.Z`)

Do **not** tag a stable release until the changes have been verified on a real Homey Pro:

1. `npm run verify` and `homey app validate` (`publish` level) pass cleanly with no uncommitted `app.json` drift.
2. Tested live on Homey Pro (`homey app install` or `homey app run`) across:
   - **Heating (Winter)** and **Cooling (Summer)** modes, including the **Cooling → Heating** safety shutoff.
   - Pairing a Virtual Thermostat, editing bindings via **Repair** and **App Settings**, and confirming existing Flows remain intact.
   - At least **48 hours of normal household operation** with clean app logs (no unhandled rejections or unexpected device toggles).

---

## 3. Daily Development Workflow

### Starting New Work (from `develop`)

Keep `develop` as your default working branch for ongoing changes:

```bash
git checkout develop
git pull --ff-only origin develop

# For a new feature or multi-step fix, create a short-lived branch:
git checkout -b feat/short-descriptive-name
```

Run the local verification checks before committing:

```bash
npm run verify
homey app build
homey app validate
```

Merge back into `develop` once verified (locally or via a GitHub Pull Request):

```bash
git checkout develop
git merge --no-ff feat/short-descriptive-name
git push origin develop
git branch -d feat/short-descriptive-name
```

---

## 4. Cutting a Release Candidate or Stable Release

When `develop` is green in CI and ready to release to `main`:

1. **Bump the version** in `.homeycompose/app.json`, `package.json`, and `package-lock.json`, then regenerate `app.json`:
   ```bash
   # Update version in .homeycompose/app.json, package.json, and package-lock.json
   homey app build
   ```
2. **Verify locally:**
   ```bash
   npm run verify
   homey app validate
   ```
3. **Commit the version bump on `develop`**, then merge `develop` into `main` and create an **annotated** tag:
   ```bash
   git add .homeycompose/app.json app.json package.json package-lock.json
   git commit -m "chore: bump version to 1.0.1"
   git push origin develop

   git checkout main
   git pull --ff-only origin main
   git merge --no-ff develop -m "Release v1.0.1"
   git tag -a v1.0.1 -m "VenusPilot Master Thermostat v1.0.1 — summary of changes"
   git push origin main
   git push origin v1.0.1
   ```
4. **Sync `develop` back with `main`** so both branches share the merge commit, and return to `develop`:
   ```bash
   git checkout develop
   git merge --ff-only main
   git push origin develop
   ```

> Always use **annotated tags** (`git tag -a ... -m ...`), never lightweight tags, so every release records author, date, and release summary.

---

## 5. Emergency Hotfix Workflow (Live Bug on `main`)

If a critical bug occurs on a live Homey Pro while `develop` already contains unfinished work:

```bash
# 1. Branch off main (never off develop)
git checkout main
git pull --ff-only origin main
git checkout -b hotfix/cooling-shutoff-fix

# 2. Fix, add regression test, bump patch version, run homey app build + npm run verify + homey app validate
git commit -m "fix: handle offline cooling device during season switch"

# 3. Merge into main and tag
git checkout main
git merge --no-ff hotfix/cooling-shutoff-fix -m "Release v1.0.1 (hotfix)"
git tag -a v1.0.1 -m "Hotfix: handle offline cooling device during season switch"
git push origin main
git push origin v1.0.1

# 4. Merge back into develop immediately so the fix is never overwritten
git checkout develop
git merge --no-ff main -m "Sync hotfix v1.0.1 into develop"
git push origin develop

# 5. Clean up
git branch -d hotfix/cooling-shutoff-fix
```

---

## 6. Installing & Rolling Back on Your Homey Pro

Install **explicit Git tags** onto your Homey Pro rather than deploying `develop` blindly:

```bash
# Install a specific Release Candidate or release tag
git fetch --tags origin
git checkout v1.0.1
homey app install
```

### Instant Rollback

Homey preserves paired virtual thermostats, stored device bindings, settings, and Flows across app reinstalls. Rolling back to a previous tag takes under a minute:

```bash
git checkout v1.0.0
homey app install
```

Return to `develop` afterward before making new commits:

```bash
git checkout develop
```

---

## 7. Commit Hygiene & CI Gate

- **Commit messages:** Keep the subject line concise, English, and imperative (around 50–72 characters), e.g., `fix: evaluate cooling demand with newSettings` or `feat: add missing device unbinding UI`. Group related code, tests, and doc updates into one logical commit.
- **Automated CI (`.github/workflows/ci.yml`):** GitHub Actions runs automatically on every push and pull request targeting `main` or `develop`, and on every `v*` tag. It checks:
  1. Clean lockfile install (`npm ci`) on `ubuntu-latest` with Node.js 22.
  2. Strict TypeScript checks on both application sources (`npm run typecheck`) and unit tests (`npm run typecheck:tests`), plus compilation (`npm run build`).
  3. Full Vitest unit test suite (`npm test`).
  4. Repository integrity checks (`scripts/check-repo.mjs`): matching `version` across `.homeycompose/app.json`, `app.json`, `package.json`, and `package-lock.json` (plus tag-version match on `v*` tags), valid JSON manifests/locales, and syntactically valid inline `<script>` blocks in Settings/Pair/Repair HTML views.
  5. Homey Compose drift check (`homey app build` + `git diff --exit-code app.json`) and full Homey CLI validation (`homey app validate`).
- **Recommended GitHub setting (optional):** Under **Settings → Branches**, add a branch protection rule on `main` that blocks force-pushes and requires the `CI / verify` status check before merging.
