// The desk end to end on the stand-in: prices, price checks, launches, the watchdog,
// the hand-off commands and the published policy file.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Desk } from "../js/desk.js";
import { DEFAULT_POLICY, POLICY_RULES } from "../js/policy.js";
import { cleanLabel, findPlans, handoffCommands, loadPrices, normalizePrices } from "../js/prices.js";

const snapshot = JSON.parse(await readFile(new URL("../data/prices-snapshot.json", import.meta.url), "utf8"));
const prices = { source: "snapshot", ...normalizePrices(snapshot) };

/** A desk on a fake clock, with the snapshot prices. */
function desk() {
  let t = Date.parse("2026-12-04T12:00:00Z");
  const d = new Desk({ now: () => t, speed: 60 });
  d.loadPrices(prices);
  return { d, advance: (ms) => { t += ms; } };
}

/** The cheapest plan with at least this much memory, and its price with a disk. */
function cheapest(minVramGb, diskGb = 40) {
  const p = findPlans(prices.plans, { minVramGb, limit: 1 })[0];
  return { plan: p, hourly: Math.round((p.hourlyUsd + p.storagePerGbHourUsd * diskGb) * 1e6) / 1e6 };
}

test("the price list keeps the fields the desk uses and sorts by price", () => {
  assert.ok(prices.plans.length > 10);
  const p = prices.plans[0];
  for (const key of ["id", "name", "gpuModel", "gpuCount", "vramGb", "hourlyUsd", "storagePerGbHourUsd", "url"]) assert.ok(key in p, key);
  for (let i = 1; i < prices.plans.length; i++) assert.ok(prices.plans[i - 1].hourlyUsd <= prices.plans[i].hourlyUsd);
  assert.ok(prices.plans.every((x) => x.url.startsWith("https://apidly.com/")));
});

test("normalizePrices refuses a response without plans or in another currency", () => {
  assert.throws(() => normalizePrices({}));
  assert.throws(() => normalizePrices({ currency: "EUR", plans: [] }));
});

test("loadPrices falls back to the snapshot when apidly.com cannot be reached", async () => {
  const fake = async (url) => {
    if (String(url).startsWith("https://apidly.com/")) throw new Error("offline");
    return { ok: true, json: async () => snapshot };
  };
  const r = await loadPrices(fake);
  assert.equal(r.source, "snapshot");
  assert.equal(r.error, "offline");
  assert.equal(r.plans.length, prices.plans.length);
});

test("findPlans filters by memory, count, name and price", () => {
  const r = findPlans(prices.plans, { minVramGb: 24, gpuCount: 1, limit: 25 });
  assert.ok(r.length > 0 && r.every((p) => p.vramGb >= 24 && p.gpuCount === 1));
  const named = findPlans(prices.plans, { gpuModel: "4090" });
  assert.ok(named.length > 0 && named.every((p) => /4090/.test(`${p.gpuModel} ${p.name}`)));
  const cheap = findPlans(prices.plans, { maxHourlyUsd: 0.2 });
  assert.ok(cheap.every((p) => p.hourlyUsd <= 0.2));
  assert.equal(findPlans(prices.plans, { limit: 99 }).length, 25);
});

test("the hand-off uses apidly deploy's own flags and ends in --dry-run", () => {
  const h = handoffCommands({ planId: "rtx-3090-24gb-1x", templateId: "pytorch", diskGb: 40, label: "My Job!", hourlyUsd: 0.46904, policy: DEFAULT_POLICY });
  assert.equal(h.dryRun, "apidly deploy --plan rtx-3090-24gb-1x --template pytorch --disk 40 --label my-job --expected-price 0.46904 --dry-run");
  assert.equal(h.deploy, h.dryRun.replace(" --dry-run", ""));
  assert.equal(h.automation, "apidly automation set SERVER_ID --max-runtime-hours 1 --spend-cap 1.00");
  assert.throws(() => handoffCommands({ planId: "x; rm -rf /", templateId: "pytorch", diskGb: 40, label: "", hourlyUsd: 1, policy: DEFAULT_POLICY }));
  assert.equal(cleanLabel(""), "budget-desk");
  assert.equal(cleanLabel("a".repeat(80)).length, 60);
});

test("spend-policy.json publishes the same policy and rules the governor uses", async () => {
  const published = JSON.parse(await readFile(new URL("../spend-policy.json", import.meta.url), "utf8"));
  assert.deepEqual(published.policy, { ...DEFAULT_POLICY, allowedTools: [...DEFAULT_POLICY.allowedTools] });
  assert.deepEqual(published.rules, { ...POLICY_RULES });
});

test("a cheap plan is priced, launched without approval, watched and cleaned up", async () => {
  const { d, advance } = desk();
  const { plan, hourly } = cheapest(8);
  const priced = await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  assert.equal(priced.ok, true);
  assert.equal(priced.hourlyUsd, hourly);
  assert.equal(priced.needsApproval, false);
  assert.match(d.handoff().dryRun, new RegExp(`--plan ${plan.id} .*--expected-price ${hourly} --dry-run$`));
  const r = await d.launch({ planId: plan.id, diskGb: 40, maxHourlyUsd: hourly }, "test");
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.autoStop.maxRuntimeHours, 1);
  assert.equal(r.autoStop.spendCapCents, 100);
  assert.ok(!d.audit.some((a) => a.type === "approval"));
  advance(30_000); // half a simulated hour
  await d.watch();
  assert.ok(Math.abs(d.budget().spentUsd - hourly / 2) < 1e-6);
  const ended = await d.endServer({ serverId: r.serverId });
  assert.equal(ended.ok, true);
  assert.equal(d.server, null);
  const tools = d.audit.filter((a) => a.type === "tool").map((a) => a.tool);
  assert.deepEqual(tools, ["quote_launch", "check_launch", "deploy_server", "get_server", "get_server_cost", "stop_server", "get_server_cost", "destroy_server"]);
  assert.equal(d.audit.at(-1).type, "cleanup");
});

test("a launch above the threshold records the visitor's approval", async () => {
  const { d } = desk();
  const plan = prices.plans.find((p) => p.hourlyUsd > 0.45 && p.hourlyUsd < 0.9);
  const priced = await d.priceLaunch({ planId: plan.id, diskGb: 20 });
  assert.equal(priced.needsApproval, true);
  const check = d.checkLaunch({ planId: plan.id, diskGb: 20, maxHourlyUsd: priced.hourlyUsd });
  assert.equal(check.needsApproval, true);
  const r = await d.launch({ planId: plan.id, diskGb: 20, maxHourlyUsd: priced.hourlyUsd }, "visitor (confirmation dialog)");
  assert.equal(r.ok, true, r.reason);
  const approval = d.audit.find((a) => a.type === "approval");
  assert.equal(approval.approved, true);
  assert.equal(approval.by, "visitor (confirmation dialog)");
});

test("an expensive plan is refused by max_hourly and nothing is launched", async () => {
  const { d } = desk();
  const plan = prices.plans.find((p) => p.hourlyUsd > 1.5);
  const priced = await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  assert.equal(priced.verdict.rule, "max_hourly");
  assert.equal(d.getState().handoff, null);
  const r = await d.launch({ planId: plan.id, diskGb: 40, maxHourlyUsd: priced.hourlyUsd }, "test");
  assert.equal(r.ok, false);
  assert.equal(r.rule, "max_hourly");
  assert.equal(d.mock.servers.size, 0);
});

test("a launch without a price check is refused before the dialog", () => {
  const { d } = desk();
  const { plan, hourly } = cheapest(8);
  const check = d.checkLaunch({ planId: plan.id, diskGb: 40, maxHourlyUsd: hourly });
  assert.equal(check.ok, false);
  assert.equal(check.rule, "dry_run_required");
});

test("unknown plans, templates and bad disks are refused without a tool call", async () => {
  const { d } = desk();
  assert.equal((await d.priceLaunch({ planId: "no-such-plan", diskGb: 40 })).field, "planId");
  assert.equal((await d.priceLaunch({ planId: prices.plans[0].id, diskGb: 40, templateId: "comfyui" })).field, "templateId");
  assert.equal((await d.priceLaunch({ planId: prices.plans[0].id, diskGb: 5 })).field, "diskGb");
  assert.equal(d.audit.length, 0);
});

test("the key-limit scenario blocks the launch at the launch check", async () => {
  const { d } = desk();
  d.setScenario("key-limit");
  const { plan } = cheapest(8);
  const priced = await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  assert.equal(priced.verdict.rule, "api_blocker");
});

test("a price rise after the check is refused by Apidly's price lock", async () => {
  const { d } = desk();
  d.setScenario("price-changed");
  const { plan, hourly } = cheapest(8);
  await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  const r = await d.launch({ planId: plan.id, diskGb: 40, maxHourlyUsd: hourly }, "test");
  assert.equal(r.ok, false);
  assert.equal(r.rule, "price_changed");
  assert.equal(d.server, null);
  assert.equal(d.audit.filter((a) => a.tool === "deploy_server").at(-1).error, "price_changed");
});

test("the server stops at the runtime limit and the watchdog cleans it up", async () => {
  const { d, advance } = desk();
  const { plan, hourly } = cheapest(8);
  await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  const r = await d.launch({ planId: plan.id, diskGb: 40, maxHourlyUsd: hourly }, "test");
  advance(90_000); // 1.5 simulated hours
  const ended = await d.watch();
  assert.equal(ended.endedBy, "watchdog");
  assert.ok(Math.abs(d.budget().spentUsd - hourly) < 1e-6, "billed for exactly the 1 h limit");
  assert.ok(d.audit.some((a) => a.type === "watchdog" && /auto-stop/.test(a.message)));
  assert.equal(d.mock.servers.get(r.serverId).status, "destroyed");
});

test("one server at a time", async () => {
  const { d } = desk();
  const { plan, hourly } = cheapest(8);
  await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  await d.launch({ planId: plan.id, diskGb: 40, maxHourlyUsd: hourly }, "test");
  await d.priceLaunch({ planId: plan.id, diskGb: 40 });
  assert.equal(d.checkLaunch({ planId: plan.id, diskGb: 40, maxHourlyUsd: hourly }).rule, "one_at_a_time");
});

test("the policy form refuses bad values and audits changes", () => {
  const { d } = desk();
  assert.equal(d.setPolicy({ maxHourlyUsd: -1 }).field, "maxHourlyUsd");
  assert.equal(d.setPolicy({ approvalAboveUsd: 5, maxTaskUsd: 2 }).field, "approvalAboveUsd");
  assert.equal(d.policy.maxHourlyUsd, 1);
  assert.equal(d.setPolicy({ maxTaskUsd: 5 }).ok, true);
  assert.equal(d.audit.at(-1).type, "policy_changed");
  assert.equal(d.governor.policy.maxTaskUsd, 5);
});

test("the state the agent reads has no live objects and the audit log exports as JSON lines", async () => {
  const { d } = desk();
  await d.priceLaunch({ planId: cheapest(8).plan.id, diskGb: 40 });
  const state = d.getState();
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  const lines = d.auditJsonl().trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, d.audit.length);
});
