# VenusPilot Master Thermostat (Homey Pro App)

A Homey Apps SDK v3 TypeScript app (`com.venuspilot.master.thermostat`) that lets you create one or more **Virtual Thermostats** per Homey zone, explicitly opt in heating devices, cooling devices, and temperature sensors, flip the whole house once per season between **Heating (Winter)** and **Cooling (Summer)**, and optionally integrate with **HeatPilot-lite** for economical **DUAL auxiliary AC heating** in Winter.

## Features

### Global Season Switch (Winter / Summer)
* Control once via **App Settings**, **Flow Cards** (*Set season mode*, *Season mode is*, *Season mode changed*), or the optional **Season Switch (Global)** virtual device tile.
* **Heating mode (`heat`):** Controls **only** opted-in heating devices (`target_temperature` only; does not toggle `onoff`). Cooling devices are untouched *(unless HeatPilot DUAL auxiliary heating is explicitly enabled for the designated reference room)*.
* **Cooling mode (`cool`):** Controls **only** opted-in cooling devices (`onoff`, `target_temperature`, and sets `thermostat_mode = 'cool'` on reversible ACs that support it). Heating devices are untouched.
* **Safety transition:** Switching from **Cooling → Heating** automatically turns `off` (`onoff = false`) all opted-in cooling devices across all virtual thermostats.

### Virtual Thermostats
* **Multiple Thermostats per Zone:** Each virtual thermostat uses a unique UUID, allowing unlimited virtual thermostats inside any Homey zone.
* **Explicit Opt-In Device Picker:**
  * Available during **Pairing**, **Device Repair** (*Maintenance → Try to Repair*, preserving Flows), and the central **App Settings** overview/editor.
  * Devices are grouped by Homey zone with a climate-relevant default filter plus a **Show all Homey devices** toggle (for smart plugs/switches).
  * Automatically excludes this app's own virtual devices to prevent control loops, warns if the same physical device is linked to multiple thermostats, and surfaces missing/deleted devices so orphaned bindings can be removed cleanly.
* **Averaged Room Temperature:** Averages `measure_temperature` across selected temperature sensors (falling back to linked heating/cooling devices if no dedicated sensors are selected).
* **Automatic Cooling On/Off with Hysteresis:** In Cooling mode, optionally turns cooling devices off at `target − hysteresis` and back on at `target + hysteresis` using single-pass command dispatch. Manual `onoff` toggling is blocked in Heating mode to prevent misleading tile states.
* **Active-Season Two-Way Sync:** External `target_temperature` changes on physical thermostats of the currently active season sync back to the virtual thermostat (with an outgoing echo guard and dial-range clamping). In Heating mode, cooling ACs are never subscribed for two-way sync so DUAL heating offsets cannot pull down the primary heating setpoint.
* **Per-Thermostat Settings:** Configurable dial `min`/`max`/`step`, dial debounce delay, automatic cooling on/off toggle, and cooling hysteresis.

### HeatPilot-lite DUAL Auxiliary Heating (Optional)
* Disabled by default (`heatpilot_enabled: false`) with **zero network calls** when off or in Summer mode.
* Connects to a local **HeatPilot-lite** REST API (`GET /health`, `POST /api/v1/evaluate`, `POST /api/v1/override`) using Node.js built-in `fetch` with a configurable timeout (1000–5000 ms) and `X-API-Key` authentication.
* **Automatic Homey Presence & Sleep:** By default (`homeStateSource: "auto"`), `home_state` is derived live from Homey's built-in user presence and sleep states (`awake`, `asleep`, `away`) via `api.users` (with optional manual/Flow override, e.g. `vacation`).
* **Roles per Virtual Thermostat:**
  * `reference` (at most **one** thermostat enforced in both device settings and App Settings): sends room temperature/target and controls selected linked cooling AC(s) in `heat` mode at the lowered `ac_target_c` setpoint (plus optional quiet fan mode) without touching primary heating devices.
  * `satellite`: reports room temperature, target, active status, and `has_ac` (`false` for radiator-only guard rooms; `true` when one or more linked cooling ACs are selected for independent `AC_ONLY` heating, which never blocks the reference room, lowers smart radiator valves to 15 °C during `AC_ONLY`, and restores them on `OFF`/watchdog).
  * `none`: ignored by HeatPilot.
* **Shadow Mode & Safety:**
  * Respects `dry_run: true` (`SHADOW_DUAL` / `SHADOW_OFF`) without sending physical AC commands.
  * Skips devices whose `thermostat_mode` does not support `"heat"` and never overwrites an AC actively running in `cool` or `dry` mode.
  * Persists `dualActiveByHeatPilot` across app restarts and runs a fail-safe watchdog that shuts off HeatPilot-activated ACs after consecutive API failures or prolonged silence (`ERROR` mode).
* **Capabilities & Flow Cards:**
  * Read-only device capabilities `heatpilot_mode` and `heatpilot_reason` (auto-added to existing paired devices on upgrade).
  * Flow cards: *HeatPilot mode changed* (trigger), *HeatPilot mode is* (condition), *Set HeatPilot home state* (action), *Set HeatPilot satellite room active* (action), and *Set HeatPilot override* (action).
  * Central **App Settings** panel with connection test (`GET /health`), live status overview, and per-thermostat HeatPilot editor.

### Resilient Dispatch & Localization
* Debounced dial updates, per-device `min`/`max`/`step` clamping, capability verification before writing, partial-failure isolation (`Promise.allSettled`), serialized season transitions, and full subscription/timer cleanup on device deletion or app unload.
* Localized in **English** (`en`) and **Dutch** (`nl`).

## Requirements

* **Homey Pro** (Early 2023, Mini, or updated 2019) or **Homey Self-Hosted Server** running **Homey OS >= 10.0.0** (`platforms: ["local"]`, requires `homey:manager:api`).
* **Node.js >= 22** (required by Homey CLI & `homey-api`) and the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started) (`npm install -g homey`).

## Development & Validation

```bash
# 1. Install dependencies
npm ci

# 2. Run full local verification (typecheck, test typecheck, build, unit tests, repo checks)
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
.github/workflows/
  ci.yml                                 # Automated CI (typecheck, tests, repo checks, Homey validate)
.homeycompose/
  app.json                               # Manifest (SDK v3, homey:manager:api, API routes)
  capabilities/                          # season_mode, season_mode_indicator, heatpilot_mode, heatpilot_reason
  flow/                                  # Season & HeatPilot trigger, condition & action Flow cards
docs/
  GIT_WORKFLOW.md                        # Branching model, SemVer release process & rollback guide
drivers/
  virtual-thermostat/                    # Virtual thermostat driver, device, pair & repair UIs
  season-switch/                         # Optional global season switch tile driver
lib/
  AppContract.ts                         # Typed app/driver interfaces
  HeatPilotClient.ts                     # Built-in fetch REST client for HeatPilot-lite
  HeatPilotCoordinator.ts                # Polling, Shadow Mode, DUAL dispatch & fail-safe watchdog
  HomeyApiService.ts                     # Shared HomeyAPI.createAppAPI() singleton wrapper
  ThermostatController.ts                # Pure seasonal routing, clamping & hysteresis logic
  types.ts                               # Domain types
locales/
  en.json / nl.json                      # English and Dutch UI/Flow/error translations
scripts/
  check-repo.mjs                         # Version/ID consistency, JSON & inline HTML script checks
settings/
  index.html                             # Global season toggle, thermostat bindings & HeatPilot UI
tests/
  ThermostatController.test.ts           # Controller & helper unit tests
  AppAndDevice.test.ts                   # Device, App, HomeyApiService & API unit tests
  HeatPilot.test.ts                      # HeatPilot client & coordinator unit tests
app.ts                                   # App lifecycle, global season state, HeatPilot & Flows
api.ts                                   # SDK v3 App Web API for settings/index.html
```
