import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { validateSpendPolicy, fitsLimits } from "../tools/check_spend_policy.mjs";

const doc = JSON.parse(await readFile(new URL("../spend-policy.json", import.meta.url), "utf8"));

test("the published spend-policy.json is valid", () => {
  assert.deepEqual(validateSpendPolicy(doc), []);
});

test("invalid documents are named, not crashed on", () => {
  assert.ok(validateSpendPolicy(null).length);
  const bad = structuredClone(doc);
  bad.policy.maxHourlyUsd = -1;
  bad.policy.allowedTools = [];
  bad.policy.approvalAboveUsd = 99;
  const errs = validateSpendPolicy(bad).join(" | ");
  assert.match(errs, /maxHourlyUsd/);
  assert.match(errs, /allowedTools/);
  assert.match(errs, /approvalAboveUsd/);
});

test("fitsLimits compares against the caller's own limits", () => {
  assert.deepEqual(fitsLimits(doc, { maxHourly: 2, maxTask: 5, requireApproval: true }), []);
  assert.equal(fitsLimits(doc, { maxHourly: 0.5 }).length, 1);
  assert.equal(fitsLimits(doc, { maxTask: 0.5 }).length, 1);
});

test("the command line exits 0, 1 and 2", () => {
  const cli = new URL("../tools/check_spend_policy.mjs", import.meta.url).pathname;
  const file = new URL("../spend-policy.json", import.meta.url).pathname;
  assert.match(execFileSync("node", [cli, file, "--max-hourly", "2"], { encoding: "utf8" }), /^OK:/);
  assert.equal(spawnSync("node", [cli, file, "--max-hourly", "0.1"]).status, 1);
  assert.equal(spawnSync("node", [cli, "/nonexistent.json"]).status, 2);
});
