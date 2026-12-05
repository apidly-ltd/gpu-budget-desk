// The reads this site shares with other agent sites, through its action bridge.
// The build names this file in bridge/agent-manifest.json. When another site's assistant
// calls this site's network, the bridge loads it in a hidden frame on this site's origin,
// which has no page. Only names in the manifest's "actions.agentTools" reach its agents.
//
// Both reads return only public facts (Apidly's public price list and this site's
// published spend policy), so every site may call them. Nothing here can launch, end a
// server or see what one visitor did on the desk. Launches stay on this site's own page.
import { POLICY_RULES, defaultPolicy } from "../js/policy.js";
import { findPlans, loadPrices } from "../js/prices.js";
import { round } from "../js/governor.js";

class BridgeActions {
  /** Every site on the web: both reads return only what the public page shows. */
  static EVERY_SITE = ["*"];

  static registerActions(actions) {
    actions.register(BridgeActions.spendPolicyAction());
    actions.register(BridgeActions.findPlansAction());
  }

  static spendPolicyAction() {
    return {
      name: "get_spend_policy",
      description: "Read the spend policy this site publishes: what its agents may spend per hour and per task, the approval threshold, the tool allowlist and the rule behind each refusal. Changes nothing. Call it before asking this site to plan or price GPU work.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: BridgeActions.spendPolicy,
    };
  }

  static spendPolicy() {
    const p = defaultPolicy();
    return {
      published: new URL("../spend-policy.json", import.meta.url).href,
      policy: p,
      rules: { ...POLICY_RULES },
      launches: "Launches happen only on this site's page, after the visitor confirms them there.",
    };
  }

  static findPlansAction() {
    return {
      name: "find_plans",
      description: "Find GPU plans in Apidly's live public price list, cheapest first, with the hourly price including a suggested disk and the projected cost under the published policy. Changes nothing.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          minVramGb: { type: "integer", minimum: 0, maximum: 2000, description: "Least GPU memory in GB per server." },
          maxHourlyUsd: { type: "number", minimum: 0, maximum: 1000, description: "Highest compute price per hour, if any." },
          gpuCount: { type: "integer", minimum: 1, maximum: 16, description: "Exact number of GPUs, if asked." },
          gpuModel: { type: "string", maxLength: 40, description: "Part of a GPU model name, such as 4090." },
          limit: { type: "integer", minimum: 1, maximum: 10, description: "How many plans (default 8)." },
        },
      },
      execute: BridgeActions.findPlans,
    };
  }

  static async findPlans(args) {
    const policy = defaultPolicy();
    const prices = await loadPrices();
    return {
      ok: true,
      source: prices.source,
      priceListFrom: prices.generatedAt,
      policyRuntimeHours: policy.maxRuntimeHours,
      plans: findPlans(prices.plans, args).map((p) => {
        const diskGb = Math.max(10, p.diskGb || 0);
        const hourly = round(p.hourlyUsd + p.storagePerGbHourUsd * diskGb);
        return {
          id: p.id, name: p.name, gpuModel: p.gpuModel, gpuCount: p.gpuCount, vramGb: p.vramGb,
          computeHourlyUsd: p.hourlyUsd, suggestedDiskGb: diskGb, hourlyWithDiskUsd: hourly,
          projectedUsd: round(hourly * policy.maxRuntimeHours),
          withinPublishedPolicy: hourly <= policy.maxHourlyUsd && hourly * policy.maxRuntimeHours <= policy.maxTaskUsd,
          url: p.url,
        };
      }),
    };
  }
}

export const registerActions = BridgeActions.registerActions;
