// The spend policy this site publishes in spend-policy.json. A visitor can tighten or loosen
// it for their own tab in the page's "Spend policy" form; the agents cannot change it.
// tests/policy.test.mjs checks that this object and spend-policy.json stay the same.

export const DEFAULT_POLICY = Object.freeze({
  maxHourlyUsd: 1.0,
  maxTaskUsd: 1.0,
  approvalAboveUsd: 0.4,
  maxRuntimeHours: 1,
  quoteMaxAgeSeconds: 120,
  pollSeconds: 30,
  cleanup: "destroy",
  allowedTools: Object.freeze([
    "get_budget_status",
    "list_plans",
    "quote_launch",
    "check_launch",
    "deploy_server",
    "get_server",
    "get_server_cost",
    "stop_server",
    "destroy_server",
  ]),
});

/** A fresh, editable copy of the published policy. */
export const defaultPolicy = () => ({ ...DEFAULT_POLICY, allowedTools: [...DEFAULT_POLICY.allowedTools] });

/** The rule behind each refusal, as published in spend-policy.json. */
export const POLICY_RULES = Object.freeze({
  "allowlist": "Any tool not in allowedTools is refused.",
  "dry_run_required": "A launch needs a price check (quote_launch) and a launch check (check_launch) for the same plan, template and disk, both newer than quoteMaxAgeSeconds.",
  "api_blocker": "A launch is refused when the launch check reports a blocker, such as a key's monthly spending limit.",
  "max_hourly": "A launch above maxHourlyUsd per running hour (compute plus disk) is refused.",
  "price_lock": "Every launch passes maxHourlyUsd at the checked price, so Apidly refuses it if the price rose.",
  "task_budget": "The projected cost (hourly price x maxRuntimeHours) must fit what is left of maxTaskUsd.",
  "approval": "Above approvalAboveUsd projected, a person approves the launch in the page; the approval is written to the audit log.",
  "watchdog": "A running server is stopped and deleted when it reaches maxRuntimeHours or maxTaskUsd, and the server also carries Apidly auto-stop rules for the same limits.",
  "audit": "Every tool call, policy decision and approval is written to the audit log with the cost known at that moment."
});
