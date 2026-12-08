# Apidly GPU budget desk

[![CI](https://github.com/apidly-ltd/gpu-budget-desk/actions/workflows/test.yml/badge.svg)](https://github.com/apidly-ltd/gpu-budget-desk/actions/workflows/test.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/apidly-ltd/gpu-budget-desk/badge)](https://securityscorecards.dev/viewer/?uri=github.com/apidly-ltd/gpu-budget-desk)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Agents that can spend, inside limits they cannot talk their way around.**

An open agentic website, built to the
[Worldwide Agentic Web MVP specification](https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md).
An agent network runs in your browser, on your own LLM key. It picks a GPU plan for a job you
describe from [Apidly](https://apidly.com)'s live public prices, prices the launch twice, and
launches only inside a published spend policy. Above your approval threshold it asks you first.
Every tool call, policy decision and approval goes into an audit log. A real launch is handed off
as an `apidly deploy ... --dry-run` command you run yourself.

![The desk: spend policy, live GPU prices, launch desk, hand-off and audit log, with the assistant on the right](docs/screenshots/desk.png)

## What it does

| Part | What you get |
| --- | --- |
| **Spend policy** | Max price per hour, task budget, approval threshold and max runtime. Published defaults in [`spend-policy.json`](spend-policy.json), editable for your tab in the page. The agents can read the policy but have no tool that changes it. |
| **Live GPU prices** | Read without a key from `https://apidly.com/api/public/prices` (served with `Access-Control-Allow-Origin: *`). If apidly.com cannot be reached, the page says so and uses the snapshot in [`data/prices-snapshot.json`](data/prices-snapshot.json). |
| **Price check** | Every launch needs a list-price quote and a launch check (balance, key limits) for the same plan, template and disk, both under 120 s old. |
| **Governor** | [`js/governor.js`](js/governor.js), plain code, ported from [example 12](https://github.com/apidly-ltd/apidly-examples/tree/main/12-agent-spend-governance): tool allowlist, dry-run rule, launch-check blockers, max hourly price, price lock, task budget, approval above the threshold. Each refusal names its rule. |
| **Approval** | Every launch opens a confirmation dialog with the plan, price, projected cost and auto-stop rules. Above the threshold it becomes "Approve this launch?", and your answer is written to the audit log. |
| **Launches** | Run on an in-browser stand-in of the Apidly API ([`js/mock-apidly.js`](js/mock-apidly.js)) with the same tool names and result shapes as Apidly's MCP server, priced from the live list. Nothing is created or charged. One simulated hour passes per real minute. |
| **Two layers of limits** | The desk's watchdog stops and deletes the server at the policy's runtime or budget. The server also carries Apidly-side auto-stop rules (`maxRuntimeHours`, `spendCapCents`), and the stand-in refuses launches above the price lock, as Apidly does. |
| **Audit log** | Every tool call, policy decision, approval, watchdog action and cleanup, with the cost known at that moment. Download as JSON lines, the format the command-line agent writes. |
| **Hand-off** | `apidly deploy --plan … --template pytorch --disk … --label … --expected-price … --dry-run` and `apidly automation set SERVER_ID --max-runtime-hours … --spend-cap …`, using the flags of the [Apidly CLI](https://github.com/apidly-ltd/apidly-cli) (`@apidly/cli`). Your Apidly key never touches the page. |
| **Scenarios** | Switch the stand-in to "key reached its monthly spending limit" or "price rises between check and launch" to see those rules refuse. |

| Approval above the threshold | Hand-off | Audit log |
| --- | --- | --- |
| ![Approve this launch? dialog with plan, price per hour, projected cost and auto-stop rules](docs/screenshots/approval-dialog.png) | ![Copyable apidly deploy dry-run command and automation command](docs/screenshots/handoff.png) | ![Audit log rows: quote, check, approval, policy allowed, deploy, cost reads](docs/screenshots/audit-log.png) |

More: [a running server with the audit log](docs/screenshots/running.png) and
[the assistant's AI model settings](docs/screenshots/assistant-settings.png).

## The agent network

[`gpu_budget_desk.hocon`](gpu_budget_desk.hocon) is the source; the build writes the resolved
[`gpu_budget_desk.network.json`](gpu_budget_desk.network.json) that the browser loads.

| Agent | Job | Tools |
| --- | --- | --- |
| `budget_desk` (front) | Talks to you; reads the desk, prices plans, launches and ends servers, gives the hand-off. | `gpu_planner`, `website_*` |
| `gpu_planner` | Turns a job ("fine-tune a 7B model with LoRA") into GPU memory and returns the cheapest plans that fit the policy. | `website_find_plans` |

Site actions (each becomes a `website_<name>` tool; [`site-actions.js`](site-actions.js)):

| Action | Effect | Wraps |
| --- | --- | --- |
| `get_desk_state` | read | policy, budget, price check, server, hand-off, last audit records |
| `get_spend_policy` | read | the published policy, its rules and the policy in force |
| `find_plans` | read | live price list, filtered and priced for the policy |
| `price_launch` | write | quote + launch check through the governor |
| `launch_server` | irreversible (dialog) | governor-gated launch on the stand-in |
| `end_server` | irreversible (dialog) | stop, final cost, delete |

The governor, not the model, decides. The model only calls tools; a launch outside the policy is
refused before any dialog opens, with the rule's reason.

### Network URL and other agentic websites

Once hosted, the network's URL is the folder that holds `agent-manifest.json`, then the network
name, for example `https://<host>/gpu-budget-desk/gpu_budget_desk`. Other agentic websites can run
the network in their own visitor's browser. Through [`bridge/bridge-actions.js`](bridge/bridge-actions.js)
the desk shares two public reads with every site: `get_spend_policy` and `find_plans`. A caller can
read what this desk's agents may commit to before it delegates. Launches stay on this site's page.

## Your LLM key

Open **⚙ AI model settings** in the assistant and pick a provider (Otari, any OpenAI-compatible
router, a local model, …). The site never pays for model calls and has no
server that could receive your key.

- The key stays in this tab's **sessionStorage** only. [`js/session-keys.js`](js/session-keys.js)
  redirects the runtime's saved-setup store from localStorage to sessionStorage and drops its
  localhost cookie, so the key ends with the tab.
- **Forget my key** clears every copy and reloads the page.
- Your messages and the desk data the agents read go to the provider you pick.

## Run it locally

No build step and no dependencies. ES modules need HTTP, so serve the folder:

```shell
python3 -m http.server 8080 --bind 127.0.0.1
# open http://127.0.0.1:8080/
```

`python3 -m http.server` sends no CORS headers, which is fine for using the site. For checks where
another agentic website calls this one, use `skills/agentify-website/scripts/serve_site.mjs` from
the agentic-web repository, which sends them.

## Tests

```shell
node --test "tests/*.test.mjs"   # Node 22 or newer
```

48 tests, no network: the governor's rules one by one (`tests/governor.test.mjs`), the desk end to
end on the stand-in with the price snapshot, the watchdog, the scenarios, the hand-off flags and
the published policy file (`tests/desk.test.mjs`), and the network, manifest, actions and dialog
with the real runtime driven by a scripted model (`tests/agentified.test.mjs`), plus the peer-side policy checker (`tests/spend-policy-check.test.mjs`).

## For other agentic websites: check this desk's policy before you delegate

```shell
node tools/check_spend_policy.mjs https://apidly-ltd.github.io/gpu-budget-desk/spend-policy.json --max-hourly 2 --max-task 5 --require-approval
```

It validates the published `spend-policy.json` and exits 0 only if the limits fit inside yours (1 = invalid or
outside your limits, 2 = unreadable). No dependencies; `validateSpendPolicy` and `fitsLimits` can be imported.
Any site can publish the same file shape next to its agent network.

To check the network against the spec's builder:

```shell
node <agentic-web>/skills/agentify-website/scripts/build_network.mjs gpu_budget_desk.hocon --manifest agent-manifest.json --check
```

## Hosting

Static files only. Serve these with `Access-Control-Allow-Origin: *`: `agent-manifest.json`,
`gpu_budget_desk.network.json`, `links.json`, `agent-mcp.json`, `spend-policy.json` and
`.well-known/nsdeploy*.json` ([`_headers`](_headers) has the rules for Netlify-style hosts). Do not
block framing for `bridge/`. GitHub Pages works as is: it sends `Access-Control-Allow-Origin: *` on
every file, and [`.nojekyll`](.nojekyll) keeps the `.well-known/` folder published.

## Files

```text
index.html, styles.css, favicon.svg   the page
js/desk.js        page object shared by the page, the actions and the dialog
js/governor.js    spend governance (policy rules, approval, audit)
js/mock-apidly.js in-browser stand-in of the Apidly API
js/prices.js      live price list, plan search, hand-off commands
js/policy.js      the published policy, as code
js/session-keys.js  session-only LLM key storage
js/view.js        renders the page and wires its buttons
site.js           boots the runtime, confirmation dialog
site-actions.js   the website_* tools
gpu_budget_desk.hocon / .network.json   agent network (source / resolved)
agent-manifest.json, links.json, agent-mcp.json, .well-known/   public agent files
spend-policy.json the published spend policy
tools/check_spend_policy.mjs  peer-side validator for a published spend policy
llms.txt          plain-text summary of the site and its agent files for LLMs and crawlers
bridge/           what other agentic websites can call
runtime/          the spec's browser runtime, unchanged
data/prices-snapshot.json   fallback copy of the public price list
tests/            node --test suites
```

## Limits

- The public demo launches on a stand-in, so reviewers need no account and nothing is charged.
  Real launches are the hand-off command.
- On Apidly, spending limits per key and per server work from metered usage booked about every
  minute, so a limit can be passed by about a minute of spend. A key's limit refuses new launches
  but does not stop a running server, which is why the desk also sets auto-stop rules and watches
  the spend itself.
- In the spec's runtime, `read` and `write` tools run without a dialog; only `irreversible` ones
  ask first. Here the only `write` is `price_launch`, which creates nothing.
- The LLM provider must allow browser (CORS) calls. The network file, instructions included, is
  public by design.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The runtime in `runtime/` is the
agentic-web project's copy of the nsdeploy browser runtime (Apache 2.0, `runtime/LICENSE.txt`).

Built by [Apidly](https://apidly.com), an AI developer platform from APIDLY LTD (England & Wales,
company no. 17042735). hello@apidly.com

Built by [APIDLY LTD](https://apidly.com). More runnable examples: [apidly-examples](https://github.com/apidly-ltd/apidly-examples). See also [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and the [changelog](CHANGELOG.md).

<!-- apidly-family -->
---

Part of [Apidly](https://apidly.com) by APIDLY LTD. Docs: [apidly.com/docs](https://apidly.com/docs). More open source: [CLI](https://github.com/apidly-ltd/apidly-cli) · [examples](https://github.com/apidly-ltd/apidly-examples) · [GPU benchmarks](https://github.com/apidly-ltd/apidly-gpu-benchmarks) · [LangChain, LlamaIndex, Vercel AI SDK](https://github.com/apidly-ltd/apidly-integrations) · [JavaScript SDK](https://github.com/apidly-ltd/apidly-js) · [MCP server](https://github.com/apidly-ltd/apidly-mcp) · [Python SDK](https://github.com/apidly-ltd/apidly-python) · [voice agent](https://github.com/apidly-ltd/apidly-voice-agent) · [n8n node](https://github.com/apidly-ltd/n8n-nodes-apidly) · [GitHub Action](https://github.com/apidly-ltd/setup-apidly) · [Terraform provider](https://github.com/apidly-ltd/terraform-provider-apidly).
