// The desk's page object: one instance, `Desk.page`, shared by the page's own buttons
// (js/view.js), the assistant's site actions (site-actions.js) and the dialog (site.js).
// It has no DOM code, so the tests run it under Node.
//
// Operations refuse bad input by returning {ok: false, reason, rule?} and change nothing.

import { Governor, PolicyRefusal, round, validatePolicy } from "./governor.js";
import { MockApidly, SCENARIOS, TEMPLATES } from "./mock-apidly.js";
import { cleanLabel, findPlans, handoffCommands } from "./prices.js";
import { POLICY_RULES, defaultPolicy } from "./policy.js";

const DISK_MIN = 10;
const DISK_MAX = 2000;

/** Format a dollar amount the way the page shows it. */
export const money = (n) => (Number.isFinite(n) ? `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}` : "unknown");

export class Desk {
  /**
   * :param o: {now?: () => ms, speed?: simulated seconds per real second}
   */
  constructor(o = {}) {
    this.now = o.now ?? Date.now;
    this.speed = o.speed ?? 60;
    this.policy = defaultPolicy();
    this.prices = { source: "loading", generatedAt: "", plans: [] };
    this.listeners = new Set();
    this.version = 0;
    this.audit = [];
    this.server = null;
    this.lastLaunch = null;
    this.pricing = null;
    this.mock = new MockApidly({
      plans: () => this.prices.plans,
      keyMaxHourlyUsd: () => this.policy.maxHourlyUsd,
      now: this.now,
      speed: this.speed,
    });
    this.governor = this.newGovernor();
  }

  newGovernor() {
    return new Governor({
      client: this.mock,
      policy: this.policy,
      now: this.now,
      // Replaced for each launch with the visitor's answer from the confirmation dialog.
      approver: async () => ({ approved: false, by: "nobody (no dialog was shown)" }),
      onAudit: (line) => this.audit.push(line),
    });
  }

  /** Call fn after every change. Returns an unsubscribe function. */
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  changed() {
    this.version += 1;
    for (const fn of this.listeners) {
      try { fn(this); } catch (error) { console.error(error); }
    }
  }

  /** Use a price list from js/prices.js loadPrices(). */
  loadPrices(prices) {
    this.prices = { source: prices.source, generatedAt: prices.generatedAt, plans: prices.plans, error: prices.error };
    this.changed();
  }

  planById(id) {
    return this.prices.plans.find((p) => p.id === id) || null;
  }

  /** Spend of what this desk launched, and what is left of the task budget. */
  budget() {
    const spent = this.governor.spentUsd;
    return { spentUsd: spent, remainingUsd: round(this.policy.maxTaskUsd - spent) };
  }

  /** Cost of the running server right now, without a tool call (for the page's live meter). */
  liveCost() {
    if (!this.server) return null;
    const s = this.mock.servers.get(this.server.id);
    if (!s) return null;
    this.mock.applyAutomation(s);
    return { costUsd: this.mock.costUsd(s), runtimeHours: round(this.mock.simHours(s)), status: s.status, stoppedBy: s.stoppedBy };
  }

  /** The current price check, with how long it stays valid. */
  pricingView() {
    if (!this.pricing) return null;
    const age = Math.floor((this.now() - this.pricing.at) / 1000);
    const left = this.policy.quoteMaxAgeSeconds - age;
    const p = this.pricing;
    return {
      planId: p.planId, planName: p.planName, templateId: p.templateId, diskGb: p.diskGb, label: p.label,
      hourlyUsd: p.hourlyUsd, hourly: money(p.hourlyUsd), projectedUsd: p.projectedUsd, projected: money(p.projectedUsd),
      wouldLaunch: p.wouldLaunch, blockers: p.blockers, verdict: p.verdict,
      needsApproval: p.verdict.ok ? p.verdict.needsApproval : null,
      validForSeconds: Math.max(0, left), expired: left <= 0 || p.used === true,
    };
  }

  /**
   * The state the assistant reads: plain JSON copies, nothing live.
   */
  getState() {
    const b = this.budget();
    const pricing = this.pricingView();
    return {
      mode: "Launches run on an in-browser stand-in of the Apidly API. Nothing is created or charged. A real launch is handed off as a command the visitor runs with their own key.",
      policy: {
        maxHourly: money(this.policy.maxHourlyUsd), maxHourlyUsd: this.policy.maxHourlyUsd,
        taskBudget: money(this.policy.maxTaskUsd), maxTaskUsd: this.policy.maxTaskUsd,
        approvalAbove: money(this.policy.approvalAboveUsd), approvalAboveUsd: this.policy.approvalAboveUsd,
        maxRuntimeHours: this.policy.maxRuntimeHours, priceCheckValidSeconds: this.policy.quoteMaxAgeSeconds,
      },
      budget: { spent: money(b.spentUsd), spentUsd: b.spentUsd, remaining: money(b.remainingUsd), remainingUsd: b.remainingUsd },
      prices: { source: this.prices.source, generatedAt: this.prices.generatedAt, planCount: this.prices.plans.length },
      templates: Object.values(TEMPLATES),
      priceCheck: pricing,
      server: this.serverView(),
      lastLaunch: this.lastLaunch,
      handoff: pricing && pricing.verdict.ok ? this.handoff() : null,
      scenario: { id: this.mock.scenario, description: SCENARIOS[this.mock.scenario] },
      auditTail: this.audit.slice(-8),
    };
  }

  serverView() {
    if (!this.server) return null;
    const live = this.liveCost();
    return {
      id: this.server.id, label: this.server.label, planId: this.server.planId,
      hourlyUsd: this.server.hourlyUsd, hourly: money(this.server.hourlyUsd),
      status: live?.status ?? this.server.status, stoppedBy: live?.stoppedBy ?? null,
      costSoFar: money(live?.costUsd ?? 0), simulatedRuntimeHours: live?.runtimeHours ?? 0,
    };
  }

  /**
   * Find plans for a job from the live price list, with the projected cost under the policy.
   */
  findPlans(q = {}) {
    if (!this.prices.plans.length) return { ok: false, reason: "The price list has not loaded yet. Try again in a moment." };
    const plans = findPlans(this.prices.plans, q).map((p) => {
      const diskGb = Number.isInteger(q.diskGb) && q.diskGb >= DISK_MIN && q.diskGb <= DISK_MAX ? q.diskGb : Math.max(DISK_MIN, p.diskGb || 0);
      const hourly = round(p.hourlyUsd + p.storagePerGbHourUsd * diskGb);
      const projected = round(hourly * this.policy.maxRuntimeHours);
      return {
        id: p.id, name: p.name, gpuModel: p.gpuModel, gpuCount: p.gpuCount, vramGb: p.vramGb, vcpus: p.vcpus, ramGb: p.ramGb,
        computeHourly: money(p.hourlyUsd), suggestedDiskGb: diskGb, hourlyWithDisk: money(hourly),
        projectedForPolicyRuntime: money(projected),
        withinPolicy: hourly <= this.policy.maxHourlyUsd && projected <= this.budget().remainingUsd,
        needsApproval: projected > this.policy.approvalAboveUsd,
        url: p.url,
      };
    });
    return { ok: true, priceListFrom: this.prices.generatedAt, source: this.prices.source, policyRuntimeHours: this.policy.maxRuntimeHours, plans };
  }

  /** Check the arguments of a price check or launch before anything runs. */
  checkArgs({ planId, templateId = "pytorch", diskGb }) {
    if (!this.planById(planId)) return { ok: false, field: "planId", reason: `There is no plan "${planId}" in today's price list.` };
    if (!TEMPLATES[templateId]) return { ok: false, field: "templateId", reason: `There is no template "${templateId}". Use one of: ${Object.keys(TEMPLATES).join(", ")}.` };
    if (!Number.isInteger(diskGb) || diskGb < DISK_MIN || diskGb > DISK_MAX) {
      return { ok: false, field: "diskGb", reason: `Disk must be a whole number of GB from ${DISK_MIN} to ${DISK_MAX}.` };
    }
    return { ok: true };
  }

  /**
   * Price a launch twice, as the governor requires: the list price (quote_launch), then the
   * launch check (check_launch). Creates nothing.
   */
  async priceLaunch({ planId, templateId = "pytorch", diskGb, label = "" }) {
    const bad = this.checkArgs({ planId, templateId, diskGb });
    if (!bad.ok) return bad;
    const args = { planId, templateId, diskGb };
    const quote = await this.governor.call("quote_launch", { ...args, pricing: "on_demand" });
    if (!quote.ok) { this.changed(); return { ok: false, reason: quote.text }; }
    const check = await this.governor.call("check_launch", args);
    if (!check.ok) { this.changed(); return { ok: false, reason: check.text }; }
    const hourlyUsd = this.governor.agreedHourlyUsd();
    const verdict = this.governor.evaluate("deploy_server", { ...args, maxHourlyUsd: hourlyUsd });
    const plan = this.planById(planId);
    this.pricing = {
      ...args, label: cleanLabel(label || `budget-desk-${planId}`), planName: plan.name, hourlyUsd,
      projectedUsd: round(hourlyUsd * this.policy.maxRuntimeHours), wouldLaunch: check.data.wouldLaunch,
      blockers: check.data.blockers, verdict, at: this.now(),
    };
    this.changed();
    return { ok: true, ...this.pricingView() };
  }

  /**
   * The read-only check every launch runs first, also before the confirmation dialog opens.
   *
   * :return: {ok: false, reason, rule} or {ok: true, hourlyUsd, projectedUsd, needsApproval, plan}
   */
  checkLaunch({ planId, templateId = "pytorch", diskGb, maxHourlyUsd }) {
    const bad = this.checkArgs({ planId, templateId, diskGb });
    if (!bad.ok) return bad;
    if (this.server && ["starting", "running"].includes(this.serverView().status)) {
      return { ok: false, rule: "one_at_a_time", reason: `Server ${this.server.id} is still running. End it before launching another.` };
    }
    const verdict = this.governor.evaluate("deploy_server", { planId, templateId, diskGb, maxHourlyUsd });
    if (!verdict.ok) return { ok: false, rule: verdict.rule, reason: verdict.message };
    return {
      ok: true, hourlyUsd: verdict.hourly, projectedUsd: verdict.projected, remainingUsd: verdict.remaining,
      needsApproval: verdict.needsApproval, plan: this.planById(planId),
    };
  }

  /**
   * Launch on the stand-in. Only call this after the visitor confirmed it in a dialog that
   * showed checkLaunch's details: `approvedBy` names that dialog in the audit log.
   */
  async launch({ planId, templateId = "pytorch", diskGb, label, maxHourlyUsd }, approvedBy) {
    const check = this.checkLaunch({ planId, templateId, diskGb, maxHourlyUsd });
    if (!check.ok) {
      this.governor.note({ type: "policy", tool: "deploy_server", decision: "refused", rule: check.rule || "invalid", message: check.reason });
      this.changed();
      return check;
    }
    this.governor.approver = async () => ({ approved: Boolean(approvedBy), by: approvedBy || "nobody" });
    const finalLabel = cleanLabel(label || this.pricing?.label || `budget-desk-${planId}`);
    let r;
    try {
      r = await this.governor.call("deploy_server", {
        planId, templateId, diskGb, label: finalLabel, maxHourlyUsd, confirm: true,
        automation: { maxRuntimeHours: this.policy.maxRuntimeHours, spendCapCents: Math.round(this.policy.maxTaskUsd * 100) },
      });
    } catch (error) {
      this.changed();
      if (error instanceof PolicyRefusal) return { ok: false, rule: error.rule, reason: error.message };
      throw error;
    } finally {
      this.governor.approver = async () => ({ approved: false, by: "nobody (no dialog was shown)" });
    }
    if (this.pricing) this.pricing.used = true;
    if (!r.ok) {
      this.changed();
      return { ok: false, rule: r.code, reason: r.text };
    }
    const s = r.data.server;
    this.server = { id: s.id, label: s.label, planId, hourlyUsd: Number(s.hourlyPriceUsd), status: s.status, startedAt: this.now() };
    await this.governor.call("get_server", { serverId: s.id });
    this.lastLaunch = { serverId: s.id, planId, hourly: money(this.server.hourlyUsd), approvedBy, at: new Date(this.now()).toISOString() };
    this.changed();
    return {
      ok: true, serverId: s.id, label: s.label, planId, hourly: money(this.server.hourlyUsd),
      autoStop: r.data.automation.rules, note: "Launched on the in-browser stand-in. Nothing was created or charged.",
    };
  }

  /**
   * Read the server's cost and apply the watchdog: stop and delete it at the policy's
   * runtime or task budget. The page calls this every few seconds while a server runs.
   */
  async watch() {
    if (!this.server) return null;
    const cost = await this.governor.call("get_server_cost", { serverId: this.server.id });
    const view = this.serverView();
    const spent = this.governor.spentUsd;
    let reason = null;
    if (view.status === "stopped") reason = `Apidly's auto-stop rule on the server (${view.stoppedBy})`;
    else if (spent >= this.policy.maxTaskUsd) reason = `the task budget of ${money(this.policy.maxTaskUsd)} was reached`;
    else if (view.simulatedRuntimeHours >= this.policy.maxRuntimeHours) reason = `the policy's ${this.policy.maxRuntimeHours} h runtime was reached`;
    if (reason) {
      this.governor.note({ type: "watchdog", serverId: this.server.id, message: `Ending the server: ${reason}.` });
      return this.endServer({ serverId: this.server.id }, "watchdog");
    }
    this.changed();
    return { ok: cost.ok, spentUsd: spent };
  }

  /** Stop and delete the server, then record its final cost. */
  async endServer({ serverId }, by = "visitor") {
    if (!this.server || this.server.id !== serverId) {
      return { ok: false, reason: serverId ? `No running server ${serverId} on this desk.` : "No server is running on this desk." };
    }
    await this.governor.call("stop_server", { serverId, confirm: true });
    await this.governor.call("get_server_cost", { serverId });
    const destroyed = await this.governor.call("destroy_server", { serverId, confirm: true });
    const finalCost = this.governor.spentUsd;
    this.governor.note({ type: "cleanup", serverId, by, decision: destroyed.ok ? "destroyed" : "destroy_failed" });
    const ended = { ok: destroyed.ok, serverId, endedBy: by, finalCost: money(finalCost), ...this.budget() };
    this.server = null;
    this.changed();
    return ended;
  }

  /** The commands for a real launch, from the current price check. */
  handoff() {
    const p = this.pricing;
    if (!p) return null;
    return handoffCommands({ planId: p.planId, templateId: p.templateId, diskGb: p.diskGb, label: p.label, hourlyUsd: p.hourlyUsd, policy: this.policy });
  }

  /** Change the policy for this tab (the page's form only; no agent tool calls this). */
  setPolicy(next) {
    const policy = { ...this.policy, ...next };
    const valid = validatePolicy(policy);
    if (!valid.ok) return valid;
    if (policy.approvalAboveUsd > policy.maxTaskUsd) {
      return { ok: false, field: "approvalAboveUsd", reason: "The approval threshold cannot be above the task budget." };
    }
    Object.assign(this.policy, policy);
    if (this.pricing) {
      this.pricing.verdict = this.governor.evaluate("deploy_server", { planId: this.pricing.planId, templateId: this.pricing.templateId, diskGb: this.pricing.diskGb, maxHourlyUsd: this.pricing.hourlyUsd });
      this.pricing.projectedUsd = round(this.pricing.hourlyUsd * this.policy.maxRuntimeHours);
    }
    this.governor.note({ type: "policy_changed", by: "visitor (page form)", policy: { maxHourlyUsd: policy.maxHourlyUsd, maxTaskUsd: policy.maxTaskUsd, approvalAboveUsd: policy.approvalAboveUsd, maxRuntimeHours: policy.maxRuntimeHours } });
    this.changed();
    return { ok: true };
  }

  /** Pick how the stand-in answers (page form only). */
  setScenario(id) {
    if (!Object.hasOwn(SCENARIOS, id)) return { ok: false, reason: `Unknown scenario ${id}.` };
    this.mock.scenario = id;
    this.governor.note({ type: "scenario", scenario: id, by: "visitor (page form)" });
    this.changed();
    return { ok: true };
  }

  /** The published policy and its rules, plus the policy in force in this tab. */
  spendPolicy() {
    const p = this.policy;
    return {
      published: "spend-policy.json",
      inForceInThisTab: {
        maxHourlyUsd: p.maxHourlyUsd, maxTaskUsd: p.maxTaskUsd, approvalAboveUsd: p.approvalAboveUsd,
        maxRuntimeHours: p.maxRuntimeHours, quoteMaxAgeSeconds: p.quoteMaxAgeSeconds, allowedTools: [...p.allowedTools],
      },
      rules: { ...POLICY_RULES },
    };
  }

  /** The audit log as JSON lines, as the command-line agent writes it. */
  auditJsonl() {
    return this.audit.map((line) => JSON.stringify(line)).join("\n") + (this.audit.length ? "\n" : "");
  }
}

// The one page object.
Desk.page = new Desk();
