# VenusPilot Master Thermostat (Homey Pro App)

A Homey Apps SDK v3 TypeScript app that lets you create one or more **Virtual Thermostats** per Homey zone, explicitly opt-in any heating devices, cooling devices, and temperature sensors in Homey, and flip the whole house once per season between **Heating (Winter)** and **Cooling (Summer)**.

## Features

* **Global Season Switch (Winter / Summer):**
  * Control once via **App Settings**, **Flow Cards** (*Set season mode*, *Season mode is*, *Season mode changed*), or the optional **Season Switch (Global)** virtual device tile.
  * **Cooling mode (`cool`):** Controls **only** opted-in cooling devices (`onoff`, `target_temperature`, and sets `thermostat_mode = 'cool'` on reversible ACs that support it). Heating devices are untouched.
  * **Heating mode (`heat`):** Controls **only** opted-in heating devices (`target_temperature` only; does not toggle `onoff`). Cooling devices are untouched.
  * **Safety transition:** Switching from **Cooling → Heating** automatically turns `off` (`onoff = false`) all opted-in cooling devices across all virtual thermostats.
* **Explicit Opt-In Device Picker:**
  * Available during **Pairing**, **Device Repair** (*Maintenance → Try to Repair*, preserving Flows), and the central **App Settings** overview/editor.
  * Devices are grouped by Homey Zone, with a climate-relevant default filter plus a **Show all Homey devices** toggle (so smart plugs/switches can be opted in too).
  * Automatically excludes this app's own virtual devices to prevent control loops, and warns in App Settings if the same physical device is linked to multiple virtual thermostats.
* **Multiple Thermostats per Zone:** Each virtual thermostat uses a unique UUID, allowing unlimited virtual thermostats inside any Homey Zone.
* **Resilient Dispatch:** Debounced dial updates, per-device `min`/`max`/`step` clamping on `target_temperature`, capability verification before writing, partial-failure isolation (`Promise.allSettled`), and proper `makeCapabilityInstance().destroy()` cleanup on device deletion.

## Requirements

* **Homey Pro** (2019, Early 2023, or Mini) — requires `homey:manager:api` permission (`platforms: ["local"]`).
* **Node.js >= 18** and the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started) (`npm install -g homey`).

## Development & Validation

```bash
# 1. Install dependencies
npm ci

# 2. Run full local verification (typecheck, build, unit tests, manifest/HTML checks)
npm run verify

# 3. Build Homey Compose manifest & validate
homey app build
homey app validate

# 4. Run or install on your Homey Pro
homey app run
homey app install
```

See [docs/GIT_WORKFLOW.md](docs/GIT_WORKFLOW.md) for the branching model (`main` / `develop`), release & tagging process, and rollback guide, and [CONTRIBUTING.md](CONTRIBUTING.md) for Pull Request guidelines.

## Project Structure

```text
.homeycompose/
  app.json                               # Manifest (SDK v3, homey:manager:api, API routes)
  capabilities/                          # Custom season_mode & season_mode_indicator capabilities
  flow/                                  # Season trigger, condition & action Flow cards
drivers/
  virtual-thermostat/                    # Virtual thermostat driver, device, pair & repair UIs
  season-switch/                         # Optional global season switch tile driver
lib/
  AppContract.ts                         # Typed app/driver interfaces
  HomeyApiService.ts                     # Shared HomeyAPI.createAppAPI() singleton wrapper
  ThermostatController.ts                # Pure seasonal routing, clamping & safety logic
  types.ts                               # Domain types
settings/
  index.html                             # Global season toggle & thermostat bindings overview/editor
tests/
  ThermostatController.test.ts           # Vitest unit tests
app.ts                                   # App lifecycle, global season state & Flow registration
api.ts                                   # SDK v3 App Web API for settings/index.html
```
