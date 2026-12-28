import fs from 'node:fs';
import vm from 'node:vm';

function readJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

const jsonFiles = [
  '.homeycompose/app.json',
  '.homeycompose/capabilities/season_mode.json',
  '.homeycompose/capabilities/season_mode_indicator.json',
  '.homeycompose/capabilities/heatpilot_mode.json',
  '.homeycompose/capabilities/heatpilot_reason.json',
  '.homeycompose/flow/actions/set_season_mode.json',
  '.homeycompose/flow/actions/heatpilot_set_home_state.json',
  '.homeycompose/flow/actions/heatpilot_set_override.json',
  '.homeycompose/flow/actions/heatpilot_set_satellite_active.json',
  '.homeycompose/flow/conditions/season_mode_is.json',
  '.homeycompose/flow/conditions/heatpilot_mode_is.json',
  '.homeycompose/flow/triggers/season_mode_changed.json',
  '.homeycompose/flow/triggers/heatpilot_mode_changed.json',
  'app.json',
  'drivers/season-switch/driver.compose.json',
  'drivers/virtual-thermostat/driver.compose.json',
  'locales/en.json',
  'locales/nl.json',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
];

const parsed = new Map();
for (const file of jsonFiles) {
  parsed.set(file, readJson(file));
}

// 1. Version consistency & Homey 3-part SemVer check
const composeApp = parsed.get('.homeycompose/app.json');
const builtApp = parsed.get('app.json');
const pkg = parsed.get('package.json');
const lock = parsed.get('package-lock.json');

const versionSources = {
  '.homeycompose/app.json': composeApp.version,
  'app.json': builtApp.version,
  'package.json': pkg.version,
  'package-lock.json (root)': lock.version,
  'package-lock.json (packages[""])': lock.packages?.['']?.version,
};

const uniqueVersions = new Set(Object.values(versionSources));
if (uniqueVersions.size !== 1) {
  console.error('Version mismatch across manifest/package files:', versionSources);
  process.exit(1);
}

const version = composeApp.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(
    `Invalid Homey manifest version "${version}": must be strict X.Y.Z without pre-release suffix.`,
  );
  process.exit(1);
}

// 2. App ID / package name consistency
const idSources = {
  '.homeycompose/app.json': composeApp.id,
  'app.json': builtApp.id,
  'package.json': pkg.name,
  'package-lock.json (root)': lock.name,
  'package-lock.json (packages[""])': lock.packages?.['']?.name,
};

if (new Set(Object.values(idSources)).size !== 1) {
  console.error('App ID / package name mismatch across files:', idSources);
  process.exit(1);
}

// 3. When running on a Git tag in CI, ensure tag base version matches manifest version
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME) {
  const tag = process.env.GITHUB_REF_NAME;
  const match = /^v(\d+\.\d+\.\d+)(?:-rc\.\d+)?$/.exec(tag);
  if (!match) {
    console.error(`Tag "${tag}" does not match expected SemVer format vX.Y.Z or vX.Y.Z-rc.N`);
    process.exit(1);
  }
  if (match[1] !== version) {
    console.error(`Tag "${tag}" base version (${match[1]}) does not match manifest version (${version}).`);
    process.exit(1);
  }
}

// 4. Inline HTML <script> syntax validation
const htmlFiles = [
  'settings/index.html',
  'drivers/virtual-thermostat/pair/configure.html',
  'drivers/virtual-thermostat/repair/configure.html',
];

for (const htmlFile of htmlFiles) {
  const content = fs.readFileSync(htmlFile, 'utf8');
  const scripts = [...content.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  if (scripts.length === 0) {
    console.error(`Expected inline <script> block in ${htmlFile}`);
    process.exit(1);
  }
  for (const [, code] of scripts) {
    if (code.trim()) {
      new vm.Script(code, { filename: htmlFile });
    }
  }
}

console.log(`Repository checks passed (id=${composeApp.id}, version=${version}).`);
