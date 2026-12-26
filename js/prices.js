// Reads Apidly's public price list (no key needed) and turns it into plans the desk uses.
// Source: https://apidly.com/api/public/prices, served with Access-Control-Allow-Origin: *.

export const PRICES_URL = "https://apidly.com/api/public/prices";
export const SNAPSHOT_URL = new URL("../data/prices-snapshot.json", import.meta.url).href;

/**
 * Turn the public price list into plans.
 *
 * :param json: The parsed response of /api/public/prices.
 * :return: {generatedAt, currency, plans: [{id, name, gpuModel, gpuCount, vramGb, ...}]}
 * :raises Error: When the response does not have the expected shape.
 */
export function normalizePrices(json) {
  if (!json || !Array.isArray(json.plans)) throw new Error("The price list has no plans.");
  if (json.currency && json.currency !== "USD") throw new Error(`Unexpected currency ${json.currency}.`);
  const plans = [];
  for (const p of json.plans) {
    const hourly = Number(p.price_per_hour_usd);
    const storage = Number(p.storage_per_gb_hour_usd);
    if (typeof p.id !== "string" || !(hourly > 0) || !(storage >= 0)) continue;
    plans.push({
      id: p.id,
      name: String(p.name || p.id),
      gpuModel: String(p.gpu_model || ""),
      gpuCount: Number(p.gpu_count) || 1,
      vramGb: Number(p.vram_gb) || 0,
      vcpus: Number(p.vcpus) || 0,
      ramGb: Number(p.ram_gb) || 0,
      diskGb: Number(p.disk_gb) || 0,
      hourlyUsd: hourly,
      storagePerGbHourUsd: storage,
      availability: String(p.availability || ""),
      url: typeof p.url === "string" && p.url.startsWith("https://apidly.com/") ? p.url : "https://apidly.com/pricing",
    });
  }
  plans.sort((a, b) => a.hourlyUsd - b.hourlyUsd || a.id.localeCompare(b.id));
  return { generatedAt: String(json.generated_at || ""), currency: "USD", plans };
}

/**
 * Load the live price list, falling back to the snapshot shipped with the site.
 *
 * :param fetchImpl: fetch, injectable for tests.
 * :return: {source: "live" | "snapshot", generatedAt, plans, error?}
 */
export async function loadPrices(fetchImpl = fetch) {
  try {
    const response = await fetchImpl(PRICES_URL, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`apidly.com answered ${response.status}`);
    return { source: "live", ...normalizePrices(await response.json()) };
  } catch (error) {
    const response = await fetchImpl(SNAPSHOT_URL);
    return { source: "snapshot", error: String(error?.message || error), ...normalizePrices(await response.json()) };
  }
}

/**
 * Filter and sort plans for a job.
 *
 * :param plans: Normalized plans.
 * :param q: {minVramGb?, maxHourlyUsd?, gpuCount?, gpuModel?, limit?}
 * :return: The cheapest matching plans first.
 */
export function findPlans(plans, q = {}) {
  const model = (q.gpuModel || "").trim().toLowerCase();
  const limit = Math.min(Math.max(q.limit ?? 8, 1), 25);
  return plans
    .filter((p) => (q.minVramGb ? p.vramGb >= q.minVramGb : true))
    .filter((p) => (q.maxHourlyUsd ? p.hourlyUsd <= q.maxHourlyUsd : true))
    .filter((p) => (q.gpuCount ? p.gpuCount === q.gpuCount : true))
    .filter((p) => (model ? `${p.gpuModel} ${p.name} ${p.id}`.toLowerCase().includes(model) : true))
    .slice(0, limit);
}

/** A US dollar amount for a CLI flag: up to 6 decimals, no trailing zeros. */
export const cliUsd = (n) => String(Number(n.toFixed(6)));

/** A server label the API accepts: lowercase letters, digits and dashes, up to 60. */
export function cleanLabel(label) {
  const clean = String(label || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return clean || "budget-desk";
}

/**
 * The hand-off: the real launch, run by the person in their own terminal with their own key.
 * Flags match `apidly deploy` and `apidly automation set` in @apidly/cli.
 *
 * :param o: {planId, templateId, diskGb, label, hourlyUsd, policy}
 * :return: {dryRun, deploy, automation}: three command lines.
 */
export function handoffCommands({ planId, templateId, diskGb, label, hourlyUsd, policy }) {
  const safe = /^[a-z0-9][a-z0-9-]*$/;
  if (!safe.test(planId) || !safe.test(templateId)) throw new Error("Plan and template must be slugs.");
  const base = `apidly deploy --plan ${planId} --template ${templateId} --disk ${Math.round(diskGb)} --label ${cleanLabel(label)} --expected-price ${cliUsd(hourlyUsd)}`;
  const spendCap = Math.max(0.1, Math.min(policy.maxTaskUsd, 100000));
  return {
    dryRun: `${base} --dry-run`,
    deploy: base,
    automation: `apidly automation set SERVER_ID --max-runtime-hours ${policy.maxRuntimeHours} --spend-cap ${spendCap.toFixed(2)}`,
  };
}
