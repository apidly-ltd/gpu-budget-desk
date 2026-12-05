// The desk's own page: renders Desk.page and wires the page's buttons and forms to the same
// methods the assistant's site actions call. The page works without the assistant.
import { Desk, money } from "./desk.js";
import { SCENARIOS } from "./mock-apidly.js";
import { loadPrices } from "./prices.js";
import { SessionKeys } from "./session-keys.js";

const desk = Desk.page;
const $ = (id) => document.getElementById(id);
const WATCH_MS = 5000;

/** Create an element with text and attributes. */
function el(tag, text, attrs = {}) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function badge(text, kind) {
  return el("span", text, { class: `badge ${kind}` });
}

function setMsg(id, text, kind = "") {
  const node = $(id);
  node.textContent = text;
  node.className = `msg ${kind}`;
}

/** The confirmation dialog of site.js, shared with the assistant's launches. */
async function confirmWithDialog(action, args) {
  const { AssistantMount } = await import("../site.js");
  const content = AssistantMount.dialogContent({ action, origin: location.origin, effect: "irreversible", arguments: args });
  if (content.refusal) return { refused: content.refusal };
  const confirmed = await new Promise(AssistantMount.openDialog.bind(null, content));
  return { confirmed };
}

const View = {
  renderPolicy() {
    const p = desk.policy;
    for (const [id, key] of [["p-maxHourly", "maxHourlyUsd"], ["p-maxTask", "maxTaskUsd"], ["p-approval", "approvalAboveUsd"], ["p-runtime", "maxRuntimeHours"]]) {
      const input = $(id);
      if (document.activeElement !== input) input.value = String(p[key]);
    }
    const { spentUsd } = desk.budget();
    const live = desk.liveCost();
    const used = Math.max(spentUsd, live && ["running", "starting"].includes(live.status) ? live.costUsd : 0);
    const meter = $("budget-meter");
    meter.max = p.maxTaskUsd;
    meter.value = Math.min(used, p.maxTaskUsd);
    meter.low = p.maxTaskUsd * 0.5;
    meter.high = p.maxTaskUsd * 0.85;
    meter.optimum = 0;
    $("budget-text").textContent = `${money(used)} of ${money(p.maxTaskUsd)}`;
  },

  renderPricesStatus() {
    const s = $("prices-status");
    const pr = desk.prices;
    if (pr.source === "loading") return;
    const when = pr.generatedAt ? new Date(pr.generatedAt).toLocaleString() : "an unknown time";
    s.textContent = pr.source === "live"
      ? `Live from apidly.com/api/public/prices: ${pr.plans.length} plans, generated ${when}.`
      : `apidly.com could not be reached (${pr.error}). Showing the snapshot shipped with this site, generated ${when}.`;
  },

  filter() {
    const disk = Number($("f-disk").value);
    return {
      minVramGb: Number($("f-vram").value) || undefined,
      gpuModel: $("f-model").value.trim() || undefined,
      diskGb: Number.isInteger(disk) ? disk : undefined,
      limit: 8,
    };
  },

  renderPlans() {
    const body = $("plans-body");
    const filter = View.filter();
    // Rebuild only when something the table shows changed, so focus stays on its buttons.
    const key = JSON.stringify([desk.prices.source, desk.prices.generatedAt, desk.policy, desk.budget().remainingUsd, filter]);
    if (key === View.plansKey) return;
    View.plansKey = key;
    body.replaceChildren();
    const found = desk.findPlans(filter);
    if (!found.ok) {
      const row = el("tr");
      row.append(el("td", found.reason, { colspan: "6" }));
      body.append(row);
      return;
    }
    if (!found.plans.length) {
      const row = el("tr");
      row.append(el("td", "No plan matches. Lower the GPU memory or clear the name.", { colspan: "6" }));
      body.append(row);
      return;
    }
    for (const p of found.plans) {
      const row = el("tr");
      const name = el("td");
      const link = el("a", p.name, { href: p.url, rel: "noopener" });
      name.append(link, el("br"), el("span", p.id, { class: "muted mono" }));
      const policy = el("td");
      policy.append(p.withinPolicy ? badge(p.needsApproval ? "Needs approval" : "Within policy", p.needsApproval ? "warn" : "ok") : badge("Over limit", "bad"));
      const action = el("td");
      const button = el("button", "Price it", { type: "button", class: "small secondary", "aria-label": `Price it: ${p.name}` });
      button.addEventListener("click", () => View.price(p.id, p.suggestedDiskGb));
      action.append(button);
      row.append(name, el("td", `${p.vramGb} GB`), el("td", p.hourlyWithDisk, { class: "mono" }), el("td", p.projectedForPolicyRuntime, { class: "mono" }), policy, action);
      body.append(row);
    }
  },

  async price(planId, diskGb) {
    setMsg("launch-msg", "");
    const r = await desk.priceLaunch({ planId, diskGb });
    if (!r.ok) setMsg("launch-msg", r.reason, "bad");
    else {
      setMsg("launch-msg", `Priced ${r.planName}: ${r.hourly} per hour.`, "good");
      const card = $("pricing-card");
      card.setAttribute("tabindex", "-1");
      card.focus();
    }
  },

  renderPricing() {
    const card = $("pricing-card");
    const p = desk.pricingView();
    card.replaceChildren();
    const launch = $("launch-btn");
    if (!p) {
      card.append(el("p", "No price check yet. Price a plan above, or ask the assistant.", { class: "muted" }));
      launch.disabled = true;
      return;
    }
    const list = el("dl");
    const add = (term, value) => {
      list.append(el("dt", term));
      const dd = el("dd");
      if (value instanceof Node) dd.append(value); else dd.textContent = value;
      list.append(dd);
    };
    add("Plan", `${p.planName} (${p.planId})`);
    add("Disk", `${p.diskGb} GB, template ${p.templateId}`);
    add("Price per running hour", `${p.hourly} (list price and launch check)`);
    add("Projected", `${p.projected} for ${desk.policy.maxRuntimeHours} h`);
    add("Policy", p.verdict.ok ? badge("Allowed", "ok") : badge(`Refused: ${p.verdict.rule}`, "bad"));
    if (!p.verdict.ok) add("Why", p.verdict.message);
    if (p.verdict.ok) add("Your approval", p.needsApproval ? badge("Needed", "warn") : badge("Not needed", "ok"));
    add("Price check", p.expired ? badge("Used or expired: price it again", "bad") : `valid for ${p.validForSeconds} s`);
    card.append(list);
    const running = desk.server && ["running", "starting"].includes(desk.serverView().status);
    launch.disabled = !p.verdict.ok || p.expired || running;
  },

  renderServer() {
    const card = $("server-card");
    const s = desk.serverView();
    card.replaceChildren();
    $("end-btn").disabled = !s;
    if (!s) {
      const last = desk.lastLaunch;
      card.append(el("p", last ? `No server running. Last launch: ${last.serverId} (${last.planId}) at ${last.hourly}/h.` : "No server running.", { class: "muted" }));
      return;
    }
    const list = el("dl");
    const add = (term, value) => {
      list.append(el("dt", term));
      const dd = el("dd");
      if (value instanceof Node) dd.append(value); else dd.textContent = value;
      list.append(dd);
    };
    add("Server", `${s.label} (${s.id})`);
    add("Status", badge(s.status + (s.stoppedBy ? ` (${s.stoppedBy})` : ""), s.status === "running" ? "ok" : "warn"));
    add("Price", `${s.hourly} per hour`);
    add("Simulated runtime", `${s.simulatedRuntimeHours.toFixed(2)} h`);
    add("Cost so far", s.costSoFar);
    card.append(list);
  },

  renderHandoff() {
    const p = desk.pricingView();
    const h = p && p.verdict.ok ? desk.handoff() : null;
    $("cmd-dryrun").textContent = h ? h.dryRun : p ? "This price check is outside the policy, so there is no hand-off." : "Price a plan first.";
    $("cmd-automation").textContent = h ? h.automation : "Price a plan first.";
    for (const button of document.querySelectorAll("button.copy")) button.disabled = !h;
  },

  renderAudit() {
    const body = $("audit-body");
    body.replaceChildren();
    const lines = desk.audit.slice(-100).reverse();
    if (!lines.length) {
      const row = el("tr");
      row.append(el("td", "Nothing yet.", { colspan: "7" }));
      body.append(row);
      return;
    }
    for (const a of lines) {
      const row = el("tr");
      const decision = a.decision
        ? `${a.decision}${a.rule ? ` (${a.rule})` : ""}`
        : a.type === "approval" ? (a.approved ? `approved by ${a.by}` : `denied by ${a.by}`)
          : a.type === "tool" ? (a.ok ? "ok" : `error: ${a.error}`) : a.message || a.scenario || "";
      row.append(
        el("td", a.seq), el("td", a.ts.slice(11, 19)), el("td", a.type), el("td", a.tool || a.serverId || ""),
        el("td", decision), el("td", a.costUsd ? money(a.costUsd) : a.projectedUsd ? money(a.projectedUsd) : ""),
        el("td", Number.isFinite(a.spentUsd) ? money(a.spentUsd) : ""),
      );
      if (a.message) row.title = a.message;
      body.append(row);
    }
  },

  render() {
    View.renderPolicy();
    View.renderPricesStatus();
    View.renderPlans();
    View.renderPricing();
    View.renderServer();
    View.renderHandoff();
    View.renderAudit();
  },

  wire() {
    $("policy-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const fields = { maxHourlyUsd: "p-maxHourly", maxTaskUsd: "p-maxTask", approvalAboveUsd: "p-approval", maxRuntimeHours: "p-runtime" };
      const next = {};
      for (const [key, id] of Object.entries(fields)) {
        $(id).removeAttribute("aria-invalid");
        next[key] = Number($(id).value);
      }
      const r = desk.setPolicy(next);
      if (!r.ok) {
        if (fields[r.field]) {
          $(fields[r.field]).setAttribute("aria-invalid", "true");
          $(fields[r.field]).focus();
        }
        setMsg("policy-msg", r.reason, "bad");
      } else {
        setMsg("policy-msg", "Saved for this tab. The governor uses it from the next call.", "good");
      }
    });
    for (const id of ["f-vram", "f-model", "f-disk"]) $(id).addEventListener("input", () => View.renderPlans());
    $("plan-filter").addEventListener("submit", (event) => event.preventDefault());

    const scenario = $("scenario");
    for (const [id, label] of Object.entries(SCENARIOS)) scenario.append(new Option(label, id));
    scenario.addEventListener("change", () => desk.setScenario(scenario.value));

    $("launch-btn").addEventListener("click", async () => {
      const p = desk.pricingView();
      if (!p) return;
      const args = { planId: p.planId, templateId: p.templateId, diskGb: p.diskGb, label: p.label, maxHourlyUsd: p.hourlyUsd };
      const answer = await confirmWithDialog("launch_server", args);
      if (answer.refused) return setMsg("launch-msg", answer.refused, "bad");
      if (!answer.confirmed) return setMsg("launch-msg", "Not launched.");
      const r = await desk.launch(args, "visitor (page button)");
      setMsg("launch-msg", r.ok ? `Launched ${r.serverId} at ${r.hourly}/h on the stand-in.` : r.reason, r.ok ? "good" : "bad");
      $("launch-btn").focus();
    });

    $("end-btn").addEventListener("click", async () => {
      const s = desk.serverView();
      if (!s) return;
      const answer = await confirmWithDialog("end_server", { serverId: s.id });
      if (answer.refused) return setMsg("launch-msg", answer.refused, "bad");
      if (!answer.confirmed) return setMsg("launch-msg", "The server keeps running.");
      const r = await desk.endServer({ serverId: s.id }, "visitor (page button)");
      setMsg("launch-msg", r.ok ? `Ended ${r.serverId}. Final cost ${r.finalCost}.` : r.reason, r.ok ? "good" : "bad");
    });

    for (const button of document.querySelectorAll("button.copy")) {
      button.addEventListener("click", async () => {
        const text = $(button.dataset.copy).textContent;
        try {
          await navigator.clipboard.writeText(text);
          setMsg("copy-msg", "Copied.", "good");
        } catch {
          const range = document.createRange();
          range.selectNodeContents($(button.dataset.copy));
          getSelection().removeAllRanges();
          getSelection().addRange(range);
          setMsg("copy-msg", "Selected: press Ctrl+C or Cmd+C to copy.");
        }
      });
    }

    $("audit-download").addEventListener("click", () => {
      const url = URL.createObjectURL(new Blob([desk.auditJsonl()], { type: "application/x-ndjson" }));
      const a = el("a", null, { href: url, download: "budget-desk-audit.jsonl" });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    $("forget-key").addEventListener("click", () => {
      setMsg("key-msg", "Key and settings cleared from this tab. Reloading…", "good");
      SessionKeys.forget();
    });

    // A live meter every second; a watchdog check (an audited cost read) every few seconds.
    setInterval(() => {
      View.renderPricing();
      if (desk.server) { View.renderServer(); View.renderPolicy(); }
    }, 1000);
    setInterval(() => { if (desk.server) desk.watch(); }, WATCH_MS);
  },

  async start() {
    desk.subscribe(View.render);
    View.wire();
    View.render();
    desk.loadPrices(await loadPrices());
  },
};

View.start().catch((error) => {
  console.error("The desk could not start", error);
  $("prices-status").textContent = "The desk could not load the price list. Reload the page to try again.";
});
