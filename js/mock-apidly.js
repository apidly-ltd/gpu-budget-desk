// In-browser stand-in for the Apidly MCP server. Same tool names and result shapes as the
// offline mock in apidly-examples/12-agent-spend-governance (mock/responses.json), but
// priced from the live public price list the page reads from apidly.com.
//
// Nothing here calls the Apidly API, creates a server or charges anything. Server IDs are
// fictional ("srv_demo_1"), and the connection details use a documentation address
// (203.0.113.0/24, RFC 5737).
//
// It also copies the Apidly-side rules the desk relies on, which hold even if the agent is
// tricked: confirm=true on anything that spends, stops or deletes; a launch is refused
// when today's price is above the call's maxHourlyUsd (price lock) or above the key's
// hourly limit; and the server's own auto-stop rules (max runtime, spend cap) stop it.

import { round } from "./governor.js";

/** Canned values from apidly-examples/12-agent-spend-governance/mock/responses.json. */
export const MOCK_ACCOUNT = {
  balanceUsd: 25,
  budgetStatus: { month: "2026-12", level: "ok", percent: 12, hardStop: false, spentMicros: "12000000", spentUsd: "12.000000", budgetMicros: "100000000", budgetUsd: "100.000000" },
};

/** Templates the stand-in knows. "pytorch" is the slug the Apidly CLI's own examples use. */
export const TEMPLATES = {
  pytorch: { id: "pytorch", name: "PyTorch" },
};

/** Ways the stand-in can answer, to show each rule at work. */
export const SCENARIOS = {
  happy: "Everything passes",
  "key-limit": "The API key reached its monthly spending limit",
  "price-changed": "The price rises between the check and the launch",
};

const micros = (usdValue) => String(Math.round(usdValue * 1e6));
const fixed = (usdValue) => usdValue.toFixed(6);
const text = (t) => ({ ok: false, data: null, text: t, code: t.match(/^HTTP \d+, ([a-z_]+)/)?.[1] ?? "tool_error" });
const ok = (data) => ({ ok: true, data, text: JSON.stringify(data), code: null });

const WRITE_CONFIRM = new Set(["deploy_server", "stop_server", "destroy_server", "cancel_server_request"]);

export class MockApidly {
  /**
   * :param o: {plans: () => normalized plans, keyMaxHourlyUsd: () => number, now?: () => ms,
   *   speed?: number (simulated seconds per real second)}
   */
  constructor(o) {
    this.plans = o.plans;
    this.keyMaxHourlyUsd = o.keyMaxHourlyUsd;
    this.now = o.now ?? Date.now;
    this.speed = o.speed ?? 60;
    this.scenario = "happy";
    this.servers = new Map();
    this.nextId = 1;
  }

  /** Find a plan by its slug. */
  plan(planId) {
    return this.plans().find((p) => p.id === planId) || null;
  }

  /** Price per running hour, compute plus disk, in US dollars. */
  hourly(plan, diskGb) {
    return {
      compute: plan.hourlyUsd,
      disk: round(plan.storagePerGbHourUsd * diskGb),
      total: round(plan.hourlyUsd + plan.storagePerGbHourUsd * diskGb),
    };
  }

  /** Simulated hours a server has run. */
  simHours(server) {
    const end = server.endedAt ?? this.now();
    return ((end - server.startedAt) / 3_600_000) * this.speed;
  }

  /** Cost so far of a server, from the price it was launched at. */
  costUsd(server) {
    return round(server.hourlyUsd * this.simHours(server));
  }

  /** Apply the server's own auto-stop rules, as Apidly does on its side. */
  applyAutomation(server) {
    if (server.status !== "running" && server.status !== "starting") return;
    const rules = server.automation || {};
    const hours = this.simHours(server);
    const capUsd = rules.spendCapCents ? rules.spendCapCents / 100 : Infinity;
    const overTime = rules.maxRuntimeHours && hours >= rules.maxRuntimeHours;
    const overSpend = this.costUsd(server) >= capUsd;
    if (overTime || overSpend) {
      // Stop at the moment the rule was reached, not later.
      const limitHours = Math.min(rules.maxRuntimeHours || Infinity, capUsd / server.hourlyUsd);
      server.endedAt = server.startedAt + (limitHours / this.speed) * 3_600_000;
      server.status = "stopped";
      server.stoppedBy = overTime ? "auto_stop_max_runtime" : "auto_stop_spend_cap";
    }
  }

  /** Answer one tool call in the shape apidly-mcp returns. */
  async callTool(tool, args = {}) {
    if (WRITE_CONFIRM.has(tool) && args.confirm !== true) {
      return text(`Not done. ${tool} changes things; ask the person to confirm, then call again with confirm=true.`);
    }
    switch (tool) {
      case "get_budget_status":
        return ok({ status: structuredClone(MOCK_ACCOUNT.budgetStatus) });
      case "list_plans":
        return ok({
          plans: this.plans().map((p) => ({
            id: p.id, name: p.name, gpuModel: p.gpuModel, gpuCount: p.gpuCount, vramGb: p.vramGb, diskGb: p.diskGb,
            hourlyPriceUsd: fixed(p.hourlyUsd), hourlyPriceMicros: micros(p.hourlyUsd),
            storageHourlyMicrosPerGb: micros(p.storagePerGbHourUsd), availability: p.availability,
          })),
          nextCursor: null,
        });
      case "quote_launch":
        return this.quote(args);
      case "check_launch":
        return this.checkLaunch(args);
      case "deploy_server":
        return this.deploy(args);
      case "get_server":
        return this.getServer(args);
      case "get_server_cost":
        return this.getServerCost(args);
      case "stop_server":
        return this.stopServer(args);
      case "destroy_server":
        return this.destroyServer(args);
      case "get_server_request":
      case "cancel_server_request":
        return text("HTTP 404, not_found: No pending server request on this account.");
      default:
        return text(`mock: no recorded response for ${tool}`);
    }
  }

  quote({ planId, templateId, diskGb, pricing = "on_demand" }) {
    const plan = this.plan(planId);
    if (!plan) return text(`HTTP 404, plan_not_found: No plan ${planId}.`);
    const template = TEMPLATES[templateId];
    if (!template) return text(`HTTP 404, template_not_found: No template ${templateId}.`);
    const h = this.hourly(plan, diskGb);
    return ok({
      planId, diskGb, planName: plan.name, gpu: `${plan.gpuCount}x ${plan.gpuModel}`, availability: plan.availability,
      templateName: template.name, pricing,
      hourlyMicros: micros(h.total), hourlyUsd: `$${h.total}`, computeHourlyUsd: `$${h.compute}`,
      diskHourlyUsd: `$${h.disk}`, stoppedHourlyUsd: `$${h.disk}`,
      note: "Estimate from the current list price; it is charged while the server runs, and the disk part also while it is stopped. Nothing was created.",
    });
  }

  checkLaunch({ planId, templateId, diskGb }) {
    const plan = this.plan(planId);
    if (!plan) return text(`HTTP 404, plan_not_found: No plan ${planId}.`);
    if (!TEMPLATES[templateId]) return text(`HTTP 404, template_not_found: No template ${templateId}.`);
    const h = this.hourly(plan, diskGb);
    const blockers = [];
    if (this.scenario === "key-limit") {
      blockers.push({ code: "key_limit_reached", message: "This API key reached its monthly spending limit. Raise or remove the limit on the API keys page." });
    }
    if (MOCK_ACCOUNT.balanceUsd < h.total) {
      blockers.push({ code: "insufficient_balance", message: "The balance does not cover one hour." });
    }
    return ok({
      pricing: "on_demand", computeHourlyUsd: fixed(h.compute), diskHourlyUsd: fixed(h.disk), totalHourlyUsd: fixed(h.total),
      balanceUsd: fixed(MOCK_ACCOUNT.balanceUsd), requiredBalanceUsd: fixed(h.total), wouldLaunch: blockers.length === 0, blockers,
      note: "A check only: nothing was created and nothing was charged.",
    });
  }

  deploy({ planId, templateId, diskGb, label, maxHourlyUsd, automation }) {
    const plan = this.plan(planId);
    if (!plan) return text(`HTTP 404, plan_not_found: No plan ${planId}.`);
    if (!TEMPLATES[templateId]) return text(`HTTP 404, template_not_found: No template ${templateId}.`);
    let total = this.hourly(plan, diskGb).total;
    if (this.scenario === "price-changed") total = round(total * 1.15);
    if (maxHourlyUsd === undefined || total > maxHourlyUsd + 1e-9) {
      return text("HTTP 409, price_changed: The price went up and nothing was created or charged. Tell the person the new price, and only repeat the call with that price as the limit after they agree.");
    }
    if (total > this.keyMaxHourlyUsd() + 1e-9) {
      return text(`HTTP 403, max_hourly_exceeded: $${total}/h is above this key's hourly limit. Nothing was created.`);
    }
    const id = `srv_demo_${this.nextId++}`;
    const server = {
      id, label: label || id, planId, templateId, diskGb, hourlyUsd: total, startedAt: this.now(), endedAt: null,
      status: "starting", automation: { ...automation }, stoppedBy: null,
    };
    this.servers.set(id, server);
    return ok({
      deployment: { id: `dep_demo_${this.nextId - 1}`, status: "active", serverId: id, hourlyPriceUsd: fixed(total), pricing: "on_demand" },
      server: this.serverView(server),
      automation: { saved: true, rules: { ...automation } },
    });
  }

  serverView(server) {
    this.applyAutomation(server);
    return {
      id: server.id, label: server.label, planId: server.planId, status: server.status, stoppedBy: server.stoppedBy,
      hourlyPriceUsd: fixed(server.hourlyUsd), runtimeHours: round(this.simHours(server)),
      connection: server.status === "running" ? { ssh: "ssh -p 22022 root@203.0.113.10", host: "203.0.113.10", sshPort: 22022 } : null,
    };
  }

  getServer({ serverId }) {
    const server = this.servers.get(serverId);
    if (!server) return text(`HTTP 404, server_not_found: No server ${serverId}.`);
    if (server.status === "starting") server.status = "running";
    return ok({ server: this.serverView(server) });
  }

  getServerCost({ serverId }) {
    const server = this.servers.get(serverId);
    if (!server) return text(`HTTP 404, server_not_found: No server ${serverId}.`);
    this.applyAutomation(server);
    const total = this.costUsd(server);
    return ok({ billing: { computeMicros: micros(total), storageMicros: "0", transferMicros: "0", totalMicros: micros(total), monthTotalMicros: micros(total) } });
  }

  stopServer({ serverId }) {
    const server = this.servers.get(serverId);
    if (!server) return text(`HTTP 404, server_not_found: No server ${serverId}.`);
    this.applyAutomation(server);
    if (server.status !== "stopped" && server.status !== "destroyed") {
      server.status = "stopped";
      server.endedAt = this.now();
      server.stoppedBy = server.stoppedBy || "request";
    }
    return ok({ server: this.serverView(server) });
  }

  destroyServer({ serverId }) {
    const server = this.servers.get(serverId);
    if (!server) return text(`HTTP 404, server_not_found: No server ${serverId}.`);
    if (server.endedAt === null) server.endedAt = this.now();
    server.status = "destroyed";
    return ok({ destroyed: true, serverId });
  }
}
