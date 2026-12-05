# Security

## Reporting a vulnerability

Email **hello@apidly.com** with "SECURITY: gpu-budget-desk" in the subject. Please include the
steps to reproduce and the browser you used. Do not open a public issue for a vulnerability.
We aim to reply within 3 working days.

## Design

- **No server.** The site is static files. It has no backend, no accounts and no analytics, and
  loads no third-party scripts. A Content-Security-Policy in `index.html` limits scripts to this
  origin.
- **Your LLM key** is entered in the browser and kept in this tab's `sessionStorage` only
  (`js/session-keys.js`). It is sent only to the LLM provider you choose, never to this site.
  "Forget my key" clears it. Any script running on the page could read it, which is why the page
  loads no third-party code. Use a key with a low spending limit.
- **No Apidly key in the browser.** Prices come from Apidly's public, keyless price list.
  Launches run on an in-browser stand-in. A real launch is a command you run in your own terminal
  with your own key.
- **Agents cannot change their limits.** The spend policy is enforced by plain code
  (`js/governor.js`). The agents get no tool that edits the policy or approves a launch. Every
  launch and every server deletion opens a confirmation dialog first; a launch the policy refuses
  opens no dialog. Text in tool results is treated as data.
- **Shared with other sites:** only two public reads (`get_spend_policy`, `find_plans`) through
  `bridge/`. No write is shared.
- **Audit log** stays in the page; nothing is uploaded. Environment values are never logged, only
  their names.
- `runtime/` is the agentic-web specification's browser runtime, kept unchanged. Report issues in
  it to https://github.com/cognizant-ai-labs/agentic-web as well.
