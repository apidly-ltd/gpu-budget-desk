// The desk's own governance layer, ported to the browser from
// github.com/apidly-ltd/apidly-examples (12-agent-spend-governance/lib/governor.mjs).
//
// Every tool call goes through `Governor.call`, which:
//  - refuses any tool that is not on the policy's allowlist,
//  - refuses a billable call unless a fresh dry-run price check (quote_launch + check_launch)
//    for the same launch passed, the price is within the policy, the price lock is set, the
//    projected cost fits the remaining task budget, and a person approved it when the
//    projected cost is above the approval threshold,
//  - writes one audit record per tool call, policy decision and approval, with the cost
//    known at that moment.
//
// The rules are plain code. No model output can change them: the agents only call tools,
// and this class decides.

/** Tools that start something billed. Each needs a passing dry-run price check first. */
export const BILLABLE = new Set(["deploy_server", "launch_server", "start_server", "clone_server", "launch_again"]);

/** A refusal by a named policy rule. */
export class PolicyRefusal extends Error {
  /**
   * :param message: What the rule refused, in plain words.
   * :param rule: The rule's name, as written to the audit log.
   */
  constructor(message, rule) {
    super(message);
    this.rule = rule;
  }
}

/** "$0.46", "0.460000" or 0.46 as a number of US dollars. */
export const usd = (v) => (v === null || v === undefined || v === "" ? NaN : Number(String(v).replace(/[$,\s]/g, "")));
/** Micro-dollars (decimal string) as US dollars. */
export const usdFromMicros = (m) => (m === null || m === undefined ? NaN : Number(m) / 1e6);
/** Round to a millionth of a dollar, the API's own unit. */
export const round = (n) => Math.round(n * 1e6) / 1e6;

/** Arguments as written to the audit log: environment values are never logged, only their names. */
const auditArgs = (args) => {
  if (!args || typeof args !== "object") return args;
  const { env, ...rest } = args;
  return env ? { ...rest, env: Object.keys(env) } : rest;
};

const sameLaunch = (a, b) => a.planId === b.planId && a.templateId === b.templateId && a.diskGb === b.diskGb;

/** The policy fields, their limits and their meaning. Shared by the page form and the tests. */
export const POLICY_LIMITS = {
  maxHourlyUsd: { min: 0.01, max: 100 },
  maxTaskUsd: { min: 0.01, max: 1000 },
  approvalAboveUsd: { min: 0, max: 1000 },
  maxRuntimeHours: { min: 0.25, max: 72 },
};

/**
 * Check a policy before it is used.
 *
 * :param policy: The candidate policy.
 * :return: {ok: true} or {ok: false, reason, field}.
 */
export function validatePolicy(policy) {
  for (const [field, { min, max }] of Object.entries(POLICY_LIMITS)) {
    const value = policy?.[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      return { ok: false, field, reason: `${field} must be a number from ${min} to ${max}.` };
    }
  }
  if (!Array.isArray(policy.allowedTools) || policy.allowedTools.some((t) => typeof t !== "string")) {
    return { ok: false, field: "allowedTools", reason: "allowedTools must be a list of tool names." };
  }
  if (!(policy.quoteMaxAgeSeconds > 0)) {
    return { ok: false, field: "quoteMaxAgeSeconds", reason: "quoteMaxAgeSeconds must be above 0." };
  }
  return { ok: true };
}

export class Governor {
  /**
   * :param o: {client: {callTool(name, args)}, policy, approver(request), now?(), onAudit?(record)}
   */
  constructor(o) {
    this.client = o.client;
    this.policy = o.policy;
    this.approver = o.approver;
    this.now = o.now ?? Date.now;
    this.onAudit = o.onAudit ?? (() => {});
    this.seq = 0;
    /** @type {object[]} */
    this.records = [];
    /** Spend of what this task launched, from the last get_server_cost (US dollars). */
    this.spentUsd = 0;
    this.quote = null;
    this.check = null;
    this.approval = null;
  }

  /** Append one audit record and tell the page. */
  audit(record) {
    const line = { seq: ++this.seq, ts: new Date(this.now()).toISOString(), ...record };
    this.records.push(line);
    this.onAudit(line);
    return line;
  }

  /** The hourly price a launch is agreed at: the higher of the quote and the launch check. */
  agreedHourlyUsd() {
    return Math.max(this.quote?.hourlyUsd ?? NaN, this.check?.hourlyUsd ?? 0);
  }

  /**
   * Run every rule for a billable call without side effects. The page's confirmation dialog
   * and gateBillable both use this, so the dialog never shows a launch the gate would refuse.
   *
   * :return: {ok: false, rule, message} or {ok: true, hourly, projected, remaining, needsApproval}.
   */
  evaluate(tool, args) {
    const p = this.policy;
    const no = (rule, message) => ({ ok: false, rule, message });
    if (!p.allowedTools.includes(tool)) return no("allowlist", `${tool} is not on the policy's tool allowlist.`);
    const maxAge = p.quoteMaxAgeSeconds * 1000;
    if (!this.quote || !sameLaunch(this.quote, args) || this.now() - this.quote.at > maxAge) {
      return no("dry_run_required", `${tool} needs a price check (quote_launch) for this plan, template and disk from the last ${p.quoteMaxAgeSeconds} s.`);
    }
    if (!this.check || !sameLaunch(this.check, args) || this.now() - this.check.at > maxAge) {
      return no("dry_run_required", `${tool} needs a launch check (check_launch) for this plan, template and disk from the last ${p.quoteMaxAgeSeconds} s.`);
    }
    if (!this.check.wouldLaunch) {
      return no("api_blocker", `The launch check reported blockers: ${this.check.blockers.map((b) => b.code).join(", ")}.`);
    }
    const hourly = this.agreedHourlyUsd();
    if (!(hourly > 0)) return no("price_unknown", "The quoted price could not be read; nothing unpriced is launched.");
    if (hourly > p.maxHourlyUsd) return no("max_hourly", `$${hourly}/h is above the policy's $${p.maxHourlyUsd}/h.`);
    if (args.maxHourlyUsd === undefined || args.maxHourlyUsd > hourly + 1e-9) {
      return no("price_lock", `${tool} must pass maxHourlyUsd at the quoted $${hourly}/h, so a higher price is refused by Apidly.`);
    }
    const projected = round(hourly * p.maxRuntimeHours);
    const remaining = round(p.maxTaskUsd - this.spentUsd);
    if (projected > remaining) {
      return no("task_budget", `Projected $${projected} (${p.maxRuntimeHours} h at $${hourly}/h) is above the $${remaining} left of the task budget.`);
    }
    return { ok: true, hourly, projected, remaining, needsApproval: projected > p.approvalAboveUsd };
  }

  /** Throws PolicyRefusal (and audits it) unless the billable call may go ahead. */
  async gateBillable(tool, args) {
    const verdict = this.evaluate(tool, args);
    if (!verdict.ok) {
      this.audit({ type: "policy", tool, decision: "refused", rule: verdict.rule, message: verdict.message });
      throw new PolicyRefusal(verdict.message, verdict.rule);
    }
    const { hourly, projected, remaining } = verdict;
    if (verdict.needsApproval) {
      const request = { tool, hourlyUsd: hourly, projectedUsd: projected, maxRuntimeHours: this.policy.maxRuntimeHours, planId: args.planId };
      const answer = await this.approver(request);
      this.audit({ type: "approval", ...request, approved: answer.approved, by: answer.by });
      if (!answer.approved) {
        this.audit({ type: "policy", tool, decision: "refused", rule: "human_denied", message: `Not approved by ${answer.by}.` });
        throw new PolicyRefusal(`Not approved by ${answer.by}.`, "human_denied");
      }
      this.approval = { hourlyUsd: hourly, projectedUsd: projected, by: answer.by };
    }
    this.audit({ type: "policy", tool, decision: "allowed", hourlyUsd: hourly, projectedUsd: projected, remainingUsd: remaining });
    return { hourly, projected };
  }

  /**
   * Run one tool call under the policy.
   *
   * :return: {ok, data, text, code}
   * :raises PolicyRefusal: When a rule refuses the call; nothing was sent.
   */
  async call(tool, args = {}) {
    if (!this.policy.allowedTools.includes(tool)) {
      this.audit({ type: "policy", tool, decision: "refused", rule: "allowlist", message: `${tool} is not on the policy's tool allowlist.` });
      throw new PolicyRefusal(`${tool} is not on the policy's tool allowlist.`, "allowlist");
    }
    const billable = BILLABLE.has(tool);
    const gate = billable ? await this.gateBillable(tool, args) : null;
    const started = this.now();
    let r;
    try {
      r = await this.client.callTool(tool, args);
    } catch (e) {
      r = { ok: false, data: null, text: e instanceof Error ? e.message : String(e), code: "transport" };
    }
    this.observe(tool, args, r);
    this.audit({
      type: "tool",
      tool,
      args: auditArgs(args),
      ok: r.ok,
      ...(r.ok ? {} : { error: r.code ?? String(r.text).split("\n")[0].slice(0, 200) }),
      ms: this.now() - started,
      billable,
      // A tool call itself is free; a billable one commits up to projectedUsd (hourly price x the policy's runtime).
      costUsd: gate ? gate.projected : 0,
      ...(gate ? { hourlyUsd: gate.hourly, projectedUsd: gate.projected } : {}),
      spentUsd: this.spentUsd,
    });
    return r;
  }

  /** Remember what governance needs from a result. */
  observe(tool, args, r) {
    if (!r.ok || !r.data) return;
    const d = r.data;
    if (tool === "quote_launch") {
      this.quote = { planId: d.planId, templateId: args.templateId, diskGb: d.diskGb, hourlyUsd: usdFromMicros(d.hourlyMicros), at: this.now() };
      this.check = null; // a new quote needs a new check
    } else if (tool === "check_launch") {
      this.check = {
        planId: args.planId,
        templateId: args.templateId,
        diskGb: args.diskGb,
        hourlyUsd: usd(d.highestWithFallbacksHourlyUsd ?? d.totalHourlyUsd),
        wouldLaunch: d.wouldLaunch === true,
        blockers: Array.isArray(d.blockers) ? d.blockers : [],
        at: this.now(),
      };
    } else if (tool === "get_server_cost") {
      const total = usdFromMicros(d.billing?.totalMicros);
      if (Number.isFinite(total)) this.spentUsd = round(total);
    } else if (tool === "deploy_server") {
      // A launch uses up its price check: the next launch needs a new one.
      this.quote = null;
      this.check = null;
    }
  }

  /** Write a watchdog or cleanup note that is not a tool call. */
  note(record) {
    return this.audit({ spentUsd: this.spentUsd, ...record });
  }
}
