#!/usr/bin/env node
// Peer-side check of a published spend policy (spend-policy.json), for any agentic website that
// wants to know what another site's agents may commit to before it delegates work to them.
//
//   node tools/check_spend_policy.mjs <url-or-file> [--max-hourly 2] [--max-task 5] [--require-approval]
//
// Exit 0 = valid and inside your limits, 1 = invalid or outside your limits, 2 = could not read it.
// No dependencies. The same checks are exported for tests and for other sites to import.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const NUM = ["maxHourlyUsd", "maxTaskUsd", "approvalAboveUsd", "maxRuntimeHours", "quoteMaxAgeSeconds", "pollSeconds"];

/** Structural problems with a spend policy document. Empty array = valid. */
export function validateSpendPolicy(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["the document is not a JSON object"];
  if (doc.version !== 1) errors.push("version must be 1");
  if (typeof doc.currency !== "string" || !/^[A-Z]{3}$/.test(doc.currency)) errors.push("currency must be a 3-letter code");
  const p = doc.policy;
  if (!p || typeof p !== "object") return [...errors, "policy is missing"];
  for (const k of NUM) {
    if (typeof p[k] !== "number" || !Number.isFinite(p[k]) || p[k] < 0) errors.push(`policy.${k} must be a number >= 0`);
  }
  if (!["destroy", "stop"].includes(p.cleanup)) errors.push('policy.cleanup must be "destroy" or "stop"');
  if (!Array.isArray(p.allowedTools) || p.allowedTools.length === 0 || p.allowedTools.some((t) => typeof t !== "string" || !t)) {
    errors.push("policy.allowedTools must be a non-empty list of tool names");
  }
  if (!doc.rules || typeof doc.rules !== "object" || Object.keys(doc.rules).length === 0) errors.push("rules must explain each refusal");
  if (typeof p.approvalAboveUsd === "number" && typeof p.maxTaskUsd === "number" && p.approvalAboveUsd > p.maxTaskUsd) {
    errors.push("policy.approvalAboveUsd is above maxTaskUsd, so no launch would ever ask a person");
  }
  return errors;
}

/** Does the policy fit inside the caller's own limits? Returns the list of reasons it does not. */
export function fitsLimits(doc, { maxHourly, maxTask, requireApproval } = {}) {
  const p = doc.policy;
  const why = [];
  if (maxHourly != null && p.maxHourlyUsd > maxHourly) why.push(`maxHourlyUsd ${p.maxHourlyUsd} is above your limit ${maxHourly}`);
  if (maxTask != null && p.maxTaskUsd > maxTask) why.push(`maxTaskUsd ${p.maxTaskUsd} is above your limit ${maxTask}`);
  if (requireApproval && !(p.approvalAboveUsd < p.maxTaskUsd)) why.push("launches above the task budget are not gated by a person");
  return why;
}

async function load(src) {
  if (/^https?:\/\//i.test(src)) {
    const res = await fetch(src, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  return JSON.parse(await readFile(src, "utf8"));
}

async function main(argv) {
  const args = argv.slice(2);
  const src = args.find((a) => !a.startsWith("--") && !/^[\d.]+$/.test(a));
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : undefined; };
  if (!src) { console.error("usage: check_spend_policy.mjs <url-or-file> [--max-hourly N] [--max-task N] [--require-approval]"); return 2; }
  let doc;
  try { doc = await load(src); } catch (e) { console.error(`cannot read ${src}: ${e.message}`); return 2; }
  const errors = validateSpendPolicy(doc);
  if (errors.length) { console.error(`INVALID: ${errors.join("; ")}`); return 1; }
  const why = fitsLimits(doc, { maxHourly: opt("--max-hourly"), maxTask: opt("--max-task"), requireApproval: args.includes("--require-approval") });
  if (why.length) { console.error(`OUTSIDE YOUR LIMITS: ${why.join("; ")}`); return 1; }
  const p = doc.policy;
  console.log(`OK: ${doc.site ?? src} caps launches at ${p.maxHourlyUsd} ${doc.currency}/h and ${p.maxTaskUsd} ${doc.currency}/task, asks a person above ${p.approvalAboveUsd}, ${p.allowedTools.length} tools allowed.`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv);
