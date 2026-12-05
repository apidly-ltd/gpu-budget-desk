// Registers the desk's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
// Every action wraps a method of Desk.page, the same object the page's own buttons use,
// so the assistant and the page follow one set of rules (js/governor.js).
// The agents get no tool that changes the spend policy or the stand-in's scenario.
import { Desk } from "./js/desk.js";

class SiteActions {
  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(SiteActions.readStateAction());
    actions.register(SiteActions.findPlansAction());
    actions.register(SiteActions.priceLaunchAction());
    actions.register(SiteActions.launchAction());
    actions.register(SiteActions.endServerAction());
    actions.register(SiteActions.spendPolicyAction());
  }

  static spendPolicyAction() {
    return {
      name: "get_spend_policy",
      description: "Read the spend policy this site publishes (spend-policy.json): its limits, the rule behind each refusal, and the policy in force in this tab. Changes nothing. Call it when asked what the agents may spend or why a launch was refused.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => Desk.page.spendPolicy(),
    };
  }

  static readStateAction() {
    return {
      name: "get_desk_state",
      description: "Read the desk: the spend policy (hourly limit, task budget, approval threshold, runtime), spend so far and budget left, where the price list came from, the current price check and its hand-off commands, the running server, and the last audit records. Call it before answering about the budget, a launch or a server, and again in each turn that needs it: the visitor can also use the page.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => Desk.page.getState(),
    };
  }

  static findPlansAction() {
    return {
      name: "find_plans",
      description: "Find GPU plans in Apidly's live public price list, cheapest first, with the hourly price including the suggested disk, the projected cost for the policy's runtime, whether it fits the policy and whether it needs the visitor's approval. Changes nothing. Call it to answer which GPU fits a job; give minVramGb from the job (about 16 GB for 7B inference, 24 GB or more for 7B fine-tuning with LoRA, 48-80 GB for larger models).",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          minVramGb: { type: "integer", minimum: 0, maximum: 2000, description: "Least GPU memory in GB per server, from the job." },
          maxHourlyUsd: { type: "number", minimum: 0, maximum: 1000, description: "Highest compute price per hour the visitor named, if any." },
          gpuCount: { type: "integer", minimum: 1, maximum: 16, description: "Exact number of GPUs, only if the visitor asked." },
          gpuModel: { type: "string", maxLength: 40, description: "Part of a GPU model name the visitor asked for, such as 4090 or A100." },
          limit: { type: "integer", minimum: 1, maximum: 10, description: "How many plans to return (default 8)." },
        },
      },
      execute: (args) => Desk.page.findPlans(args),
    };
  }

  static priceLaunchAction() {
    return {
      name: "price_launch",
      description: "Price a launch twice, as the spend policy requires before any launch: the list price, then the launch check (balance and key limits). Creates nothing and charges nothing. Returns the hourly price, the projected cost, whether the policy allows it, whether the visitor must approve, how long the check stays valid, and blockers. Call it only when the visitor asks to price or launch a plan, with a planId from website_find_plans. It replaces the price check shown on the page.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["planId", "diskGb"],
        properties: {
          planId: { type: "string", minLength: 1, maxLength: 80, description: "Plan id from website_find_plans, such as rtx-3090-24gb-1x." },
          diskGb: { type: "integer", minimum: 1, maximum: 5000, description: "Disk in GB: suggestedDiskGb from website_find_plans unless the visitor asked for more." },
          templateId: { type: "string", enum: ["pytorch"], description: "Software template. Only pytorch is offered here." },
          label: { type: "string", maxLength: 60, description: "Optional server name from the visitor." },
        },
      },
      execute: (args) => Desk.page.priceLaunch(args),
    };
  }

  static launchAction() {
    return {
      name: "launch_server",
      description: "Launch the priced server on the desk's offline stand-in (nothing is created or charged). Only when the visitor asks to launch. In the turn you call it, first call website_get_desk_state and wait: pass planId, diskGb and templateId from its priceCheck, and maxHourlyUsd equal to priceCheck.hourlyUsd (the price lock). The browser shows the visitor the price, the projected cost and, above the approval threshold, asks for their approval. The site refuses a launch without a fresh price check or outside the policy. Returns the server id.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["planId", "diskGb", "maxHourlyUsd"],
        properties: {
          planId: { type: "string", minLength: 1, maxLength: 80, description: "priceCheck.planId from website_get_desk_state." },
          diskGb: { type: "integer", minimum: 1, maximum: 5000, description: "priceCheck.diskGb." },
          templateId: { type: "string", enum: ["pytorch"], description: "priceCheck.templateId." },
          maxHourlyUsd: { type: "number", minimum: 0, maximum: 1000, description: "priceCheck.hourlyUsd: the highest hourly price this launch accepts." },
          label: { type: "string", maxLength: 60, description: "priceCheck.label, or a name the visitor gave." },
        },
      },
      execute: (args) => Desk.page.launch(args, "visitor (confirmation dialog)"),
    };
  }

  static endServerAction() {
    return {
      name: "end_server",
      description: "Stop and delete the desk's running server and record its final cost. Only when the visitor asks. Take serverId from website_get_desk_state in the same turn. The browser asks the visitor to confirm.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["serverId"],
        properties: {
          serverId: { type: "string", minLength: 1, maxLength: 40, description: "server.id from website_get_desk_state." },
        },
      },
      execute: (args) => Desk.page.endServer(args, "visitor (confirmation dialog)"),
    };
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
