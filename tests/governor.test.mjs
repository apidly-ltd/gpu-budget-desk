// Policy logic of js/governor.js: every rule refuses what it should, and nothing else.
// Run: node --test "tests/*.test.mjs"
import assert from "node:assert/strict";
import test from "node:test";
import { Governor, PolicyRefusal, validatePolicy } from "../js/governor.js";
import { defaultPolicy } from "../js/policy.js";

/** A client that answers quote/check like the stand-in, at a given price. */
function client({ hourly = 0.46, check = hourly, wouldLaunch = true, blockers = [] } = {}) {
  const calls = [];
  return {
    calls,
    async callTool(tool, args) {
      calls.push({ tool, args });
      if (tool === "quote_launch") return { ok: true, data: { planId: args.planId, diskGb: args.diskGb, hourlyMicros: String(Math.round(hourly * 1e6)) } };
      if (tool === "check_launch") return { ok: true, data: { totalHourlyUsd: check.toFixed(6), wouldLaunch, blockers } };
      if (tool === "get_server_cost") return { ok: true, data: { billing: { totalMicros: String(Math.round(this.spent * 1e6)) } } };
      return { ok: true, data: { server: { id: "srv_t" } } };
    },
    spent: 0,
  };
}

const LAUNCH = { planId: "rtx-3090-24gb-1x", templateId: "pytorch", diskGb: 40 };

function governor(opts = {}, policy = {}) {
  let t = 1_000_000;
  const approvals = [];
  const g = new Governor({
    client: client(opts),
    policy: { ...defaultPolicy(), ...policy },
    now: () => t,
    approver: async (request) => { approvals.push(request); return opts.approve ?? { approved: true, by: "test" }; },
  });
  return { g, approvals, advance: (ms) => { t += ms; } };
}

async function priced(g) {
  await g.call("quote_launch", { ...LAUNCH, pricing: "on_demand" });
  await g.call("check_launch", LAUNCH);
}

async function refusal(promise) {
  try { await promise; } catch (e) { assert.ok(e instanceof PolicyRefusal); return e.rule; }
  assert.fail("expected a PolicyRefusal");
}

test("a tool outside the allowlist is refused and audited", async () => {
  const { g } = governor();
  assert.equal(await refusal(g.call("set_billing_limit", {})), "allowlist");
  assert.equal(g.records.at(-1).rule, "allowlist");
  assert.equal(g.client.calls.length, 0);
});

test("a launch without a price check is refused", async () => {
  const { g } = governor();
  assert.equal(await refusal(g.call("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46 })), "dry_run_required");
  assert.ok(!g.client.calls.some((c) => c.tool === "deploy_server"));
});

test("a quote without a launch check is refused", async () => {
  const { g } = governor();
  await g.call("quote_launch", LAUNCH);
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46 }).rule, "dry_run_required");
});

test("a price check for another plan or disk does not count", async () => {
  const { g } = governor();
  await priced(g);
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, diskGb: 80, maxHourlyUsd: 0.46 }).rule, "dry_run_required");
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, planId: "other", maxHourlyUsd: 0.46 }).rule, "dry_run_required");
});

test("a price check expires after quoteMaxAgeSeconds", async () => {
  const { g, advance } = governor();
  await priced(g);
  advance(119_000);
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46 }).ok, true);
  advance(2_000);
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46 }).rule, "dry_run_required");
});

test("blockers from the launch check refuse the launch", async () => {
  const { g } = governor({ wouldLaunch: false, blockers: [{ code: "key_limit_reached" }] });
  await priced(g);
  const v = g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46 });
  assert.equal(v.rule, "api_blocker");
  assert.match(v.message, /key_limit_reached/);
});

test("the agreed price is the higher of quote and check, and max_hourly applies to it", async () => {
  const { g } = governor({ hourly: 0.9, check: 1.05 });
  await priced(g);
  assert.equal(g.agreedHourlyUsd(), 1.05);
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 1.05 }).rule, "max_hourly");
});

test("a launch at exactly maxHourlyUsd is allowed", async () => {
  const { g } = governor({ hourly: 1.0 }, { approvalAboveUsd: 1 });
  await priced(g);
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 1.0 }).ok, true);
});

test("the price lock must be set at or below the checked price", async () => {
  const { g } = governor();
  await priced(g);
  assert.equal(g.evaluate("deploy_server", LAUNCH).rule, "price_lock");
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.47 }).rule, "price_lock");
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46 }).ok, true);
});

test("the projected cost must fit what is left of the task budget", async () => {
  const { g } = governor({ hourly: 0.5 }, { maxRuntimeHours: 3, maxTaskUsd: 1.2, approvalAboveUsd: 10 });
  await priced(g);
  const v = g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.5 });
  assert.equal(v.rule, "task_budget");
  assert.match(v.message, /Projected \$1.5/);
  g.policy.maxTaskUsd = 1.5;
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.5 }).ok, true);
  g.spentUsd = 0.01;
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.5 }).rule, "task_budget");
});

test("below the approval threshold no approval is asked", async () => {
  const { g, approvals } = governor({ hourly: 0.3 });
  await priced(g);
  const r = await g.call("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.3, confirm: true });
  assert.equal(r.ok, true);
  assert.equal(approvals.length, 0);
  const tool = g.records.at(-1);
  assert.equal(tool.type, "tool");
  assert.equal(tool.costUsd, 0.3);
  assert.equal(tool.billable, true);
});

test("above the threshold the approver is asked, and the answer is audited", async () => {
  const { g, approvals } = governor({ hourly: 0.46 });
  await priced(g);
  await g.call("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46, confirm: true });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].projectedUsd, 0.46);
  const approval = g.records.find((r) => r.type === "approval");
  assert.equal(approval.approved, true);
  assert.equal(approval.by, "test");
});

test("a denied approval refuses the launch and sends nothing", async () => {
  const { g } = governor({ hourly: 0.46, approve: { approved: false, by: "visitor" } });
  await priced(g);
  assert.equal(await refusal(g.call("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.46, confirm: true })), "human_denied");
  assert.ok(!g.client.calls.some((c) => c.tool === "deploy_server"));
});

test("a launch uses up its price check", async () => {
  const { g } = governor({ hourly: 0.3 });
  await priced(g);
  await g.call("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.3, confirm: true });
  assert.equal(g.evaluate("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.3 }).rule, "dry_run_required");
});

test("environment values never reach the audit log", async () => {
  const { g } = governor({ hourly: 0.3 });
  await priced(g);
  await g.call("deploy_server", { ...LAUNCH, maxHourlyUsd: 0.3, confirm: true, env: { HF_TOKEN: "hf_secret" } });
  assert.ok(!JSON.stringify(g.records).includes("hf_secret"));
  assert.deepEqual(g.records.at(-1).args.env, ["HF_TOKEN"]);
});

test("audit records are numbered in order", async () => {
  const { g } = governor();
  await priced(g);
  assert.deepEqual(g.records.map((r) => r.seq), [1, 2]);
});

test("validatePolicy refuses values outside the limits", () => {
  assert.equal(validatePolicy(defaultPolicy()).ok, true);
  assert.equal(validatePolicy({ ...defaultPolicy(), maxHourlyUsd: 0 }).field, "maxHourlyUsd");
  assert.equal(validatePolicy({ ...defaultPolicy(), maxRuntimeHours: 100 }).field, "maxRuntimeHours");
  assert.equal(validatePolicy({ ...defaultPolicy(), maxTaskUsd: Number.NaN }).field, "maxTaskUsd");
  assert.equal(validatePolicy({ ...defaultPolicy(), allowedTools: "all" }).field, "allowedTools");
});
