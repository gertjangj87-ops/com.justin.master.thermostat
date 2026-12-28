# Contributing to VenusPilot Master Thermostat

Thank you for your interest in contributing! This repository uses a lightweight `main` + `develop` Git workflow documented in full in [docs/GIT_WORKFLOW.md](docs/GIT_WORKFLOW.md).

## Quick Start

1. **Fork and clone** the repository, then install dependencies:
   ```bash
   npm ci
   ```
2. **Branch off `develop`** (Pull Requests should target `develop`, not `main`):
   ```bash
   git checkout develop
   git pull --ff-only origin develop
   git checkout -b feat/your-topic   # or fix/your-bug
   ```
3. **Make your changes** and add or update unit tests in `tests/`.
   - If you edit `.homeycompose/**` or `drivers/*/driver.compose.json`, regenerate `app.json` with `homey app build`.
   - If you add user-facing text, update both `locales/en.json` and `locales/nl.json`.
4. **Verify locally** before pushing:
   ```bash
   npm run verify
   homey app build
   homey app validate
   ```
5. **Open a Pull Request** targeting `develop` with a clear summary of what changed and how it was tested.
