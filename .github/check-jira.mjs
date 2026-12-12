// Exercise the actual Jira PR title workflow script without network access or repository writes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workflowText = fs.readFileSync(
  path.join(__dirname, "workflows/jira-development.yml"),
  "utf8",
);

assert.match(workflowText, /^permissions:\s*\{\}\s*$/m);
assert.match(workflowText, /branches:\s*\['main'\]/);
assert.match(workflowText, /types:\s*\[[^\]]*\bedited\b[^\]]*\]/);
assert.match(workflowText, /contents:\s*read/);
assert.match(
  workflowText,
  /uses:\s*actions\/github-script@[0-9a-f]{40}\b/,
);

const scriptMatch = workflowText.match(
  /script:\s*\|\n((?:[ \t]+.*\n?|\n)+)$/,
);
assert.ok(scriptMatch, "Expected script block in jira-development.yml");

const rawLines = scriptMatch[1].replace(/\n+$/, "").split("\n");
const indent = Math.min(
  ...rawLines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^ */)[0].length),
);
const script = rawLines.map((line) => line.slice(indent)).join("\n");
assert.ok(!script.includes("${{"), "Workflow script must not interpolate GitHub expressions");

for (const [title, login, type, ref, pass] of [
  [
    "MUSE-1 Mirror repository instructions",
    "developer",
    "User",
    "aj/muse-1-repo-instructions",
    true,
  ],
  ["ci: [MUSE-12] configure delivery", "developer", "User", "aj/feature", true],
  ["Fix link MUSE-8", "developer", "User", "aj/feature", true],
  [
    "Mirror repository instructions",
    "developer",
    "User",
    "aj/muse-1-repo-instructions",
    false,
  ],
  ["MUSE-0 invalid key", "developer", "User", "aj/feature", false],
  ["OTHERMUSE-12 not our key", "developer", "User", "aj/feature", false],
  ["MUSE-12abc not a key", "developer", "User", "aj/feature", false],
  ["muse-12 wrong case", "developer", "User", "aj/feature", false],
  [
    "Update dependencies",
    "dependabot[bot]",
    "Bot",
    "dependabot/npm_and_yarn/lib",
    true,
  ],
  [
    "Update dependencies",
    "developer",
    "User",
    "dependabot/npm_and_yarn/lib",
    false,
  ],
  [
    "Update dependencies",
    "dependabot[bot]",
    "User",
    "dependabot/npm_and_yarn/lib",
    false,
  ],
  ["Update dependencies", "dependabot[bot]", "Bot", "aj/feature", false],
  [
    "MUSE-12 $(echo should-not-execute) `globalThis.injected=true`",
    "developer",
    "User",
    "aj/feature",
    true,
  ],
]) {
  const errors = [];
  const sandbox = {
    context: {
      payload: {
        pull_request: { title, user: { login, type }, head: { ref } },
      },
    },
    core: { setFailed: (message) => errors.push(message), notice: () => {} },
  };
  runInNewContext(`(function () { ${script} })()`, sandbox, {
    timeout: 1000,
  });
  assert.equal(errors.length === 0, pass, title);
  assert.equal(sandbox.injected, undefined);
}

console.log(
  "Jira workflow policy: 13 fixtures passed; read-only permissions verified.",
);
