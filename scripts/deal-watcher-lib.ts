/**
 * Pure logic for the deal watcher (scripts/deal-watcher.ts): parsing grid
 * rows, deal identity, the daily state transitions, task templates, the
 * closing reply rule, and the CSV / Slack summary text. No I/O here — every
 * function is covered by scripts/deal-watcher-lib.test.ts.
 *
 * SOLD PRICE NEVER ENTERS: on a Closed row FlexMLS's "Price" column is the
 * sold price, so the Closed grid is read with an allowlist that excludes it
 * (CLOSED_COLUMNS) and no type here has a sold-price field. List price comes
 * only from the Pending row (PENDING_COLUMNS includes `price`, which on a
 * Pending row is the current list price).
 */
import type { RawGridRow } from "./flexmls-session.ts";

// ------------------------------------------------------------- columns ----

const COMMON_COLUMNS = [
  "status",
  "address",
  "userdefined2", // Area
  "subdivision",
  "type",
  "book_sec", // Sub-type
  "status_change_date",
  "me_tech_id", // Listing Member: [agent, office, co-agent, co-office]
  "sell_agent_id", // Selling Member: [buyer's agent, co-buyer's agent]
  "sell_agency_id", // Selling Office (its card is the BROKER's — never used for the agent)
];

/** Pending grid: `price` is the current LIST price on a Pending row. */
export const PENDING_COLUMNS = [...COMMON_COLUMNS, "price"];
/** Closed grid: no price column of any kind — Price on a Closed row is the sold price. */
export const CLOSED_COLUMNS = [...COMMON_COLUMNS, "sold_date"];

/** Any column whose header label mentions nightly rental (added to the template by hand, optional). */
/**
 * The grid column holding the Yes/No "Nightly Rental Allowed" field. The display
 * template also offers "Minimum Number of Days for Nightly Rental" (a number), so
 * never take a header that mentions minimum/days/number, and prefer the exact
 * "Nightly Rental Allowed" label regardless of column order.
 */
export function nightlyRentalColumn(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  const exact = entries.find(([, label]) => /nightly\s+rentals?\s+allowed/i.test(label));
  if (exact) return exact[0];
  return entries.find(([, label]) => /nightly/i.test(label) && !/minimum|min\b|days|number|#/i.test(label))?.[0] || "";
}

// ---------------------------------------------------------------- types ----

export type Member = { name: string; memberId: string; listingTechId: string };

export type DealRow = {
  mlsNumber: string;
  status: "pending" | "closed" | "other";
  rawStatus: string;
  address: string;
  area: string;
  subdivision: string;
  propertyType: string;
  /** ISO date the row last changed status (= went pending, on the Pending grid). */
  statusChangeDate: string;
  /** Pending rows only. Always null on a Closed row. */
  listPrice: number | null;
  closedDate: string;
  listingAgent: Member | null;
  listingBrokerage: string;
  buyerAgents: Member[];
  buyerOffice: string;
  nightlyRentalRaw: string;
};

export type DealType = "str" | "second_home";
export type DealStatus = "pending" | "exited" | "closed";

/** A row of public.deals (snake_case, as stored). */
export type DealRecord = {
  deal_id: string;
  mls_number: string;
  buyer_agent_key: string;
  buyer_agent_name: string;
  buyer_agent_member_id: string | null;
  buyer_agent_email: string | null;
  buyer_agent_phone: string | null;
  buyer_office: string | null;
  co_buyer_agent_name: string | null;
  co_buyer_agent_email: string | null;
  listing_agent_name: string | null;
  listing_agent_member_id: string | null;
  listing_brokerage: string | null;
  dual_agency: boolean;
  address: string;
  city: string | null;
  area: string | null;
  subdivision: string | null;
  property_type: string | null;
  list_price: number | null;
  nightly_rental_raw: string | null;
  nightly_rental_source: string | null;
  deal_type: DealType;
  status: DealStatus;
  exit_reason: string | null;
  pending_date: string | null;
  closed_date: string | null;
  first_seen_at: string;
  last_seen_at: string;
  exited_at: string | null;
  evaluation_id: string | null;
  evaluation_status: string | null;
  pre_url: string | null;
  eval_match: string | null;
  hubspot_contact_id: string | null;
  pending_task_id: string | null;
  pending_task_template: string | null;
  pending_task_created_at: string | null;
  pending_task_cancelled_at: string | null;
  closing_task_id: string | null;
  closing_task_template: string | null;
  closing_task_created_at: string | null;
  reply_checked_at: string | null;
  reply_check_result: string | null;
  last_replied_at: string | null;
  min_list_price_at_entry: number | null;
  mode: "dry_run" | "live" | "baseline";
};

// -------------------------------------------------------------- parsing ----

export function parseUsDate(value: string): string {
  const m = (value || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return "";
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

export function parseMoney(value: string): number | null {
  const digits = (value || "").replace(/[^\d.]/g, "");
  const n = Number(digits);
  return digits && Number.isFinite(n) && n > 0 ? n : null;
}

/** "Pending - Status Change" → pending; "Closed - Status Change" → closed. */
export function normalizeStatus(raw: string): DealRow["status"] {
  const s = (raw || "").toLowerCase();
  if (s.startsWith("closed")) return "closed";
  if (s.startsWith("pending") || s.includes("under contract")) return "pending";
  return "other";
}

/** Strip a trailing "(CODE)" office code: "Engel & Volkers Park City (3111)" → "Engel & Volkers Park City". */
export function cleanOffice(value: string): string {
  let out = (value || "").trim();
  while (/\s*\([^)]*\)\s*$/.test(out)) out = out.replace(/\s*\([^)]*\)\s*$/, "");
  return out.trim() || (value || "").trim();
}

function memberFrom(link: { text: string; onclick: string } | undefined): Member | null {
  if (!link) return null;
  return {
    name: link.text,
    memberId: link.onclick.match(/showBusinessCard\('([^']+)'/)?.[1] || "",
    listingTechId: link.onclick.match(/selectL\('([^']+)'/)?.[1] || "",
  };
}

/**
 * Reduce an allowlisted grid row to a DealRow. `kind` decides whether list
 * price is read at all: a Closed row's price is never looked at (and the
 * Closed allowlist doesn't fetch it in the first place).
 */
export function parseDealRow(raw: RawGridRow, kind: "pending" | "closed", nightlyColumn = ""): DealRow {
  const c = raw.cells;
  const listingLinks = raw.links.me_tech_id || [];
  const buyerLinks = raw.links.sell_agent_id || [];
  const officeLinks = raw.links.sell_agency_id || [];
  return {
    mlsNumber: raw.mlsNumber,
    status: normalizeStatus(c.status || ""),
    rawStatus: c.status || "",
    address: c.address || "",
    area: c.userdefined2 || "",
    subdivision: c.subdivision || "",
    propertyType: [c.type, c.book_sec].filter(Boolean).join("/"),
    statusChangeDate: parseUsDate(c.status_change_date || ""),
    listPrice: kind === "pending" ? parseMoney(c.price || "") : null,
    closedDate: kind === "closed" ? parseUsDate(c.sold_date || "") || parseUsDate(c.status_change_date || "") : "",
    listingAgent: memberFrom(listingLinks[0]),
    listingBrokerage: cleanOffice(listingLinks[1]?.text || ""),
    buyerAgents: buyerLinks.map(memberFrom).filter((m): m is Member => Boolean(m && m.name)),
    buyerOffice: cleanOffice(officeLinks[0]?.text || c.sell_agency_id || ""),
    nightlyRentalRaw: nightlyColumn ? (c[nightlyColumn] || "").trim() : "",
  };
}

// ------------------------------------------------------------- identity ----

/** Buyer's agent identity: FlexMLS member id when present, else name + office. */
export function buyerAgentKey(agent: Member | null, office: string): string {
  if (!agent) return "";
  if (agent.memberId) return `m:${agent.memberId}`;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `n:${norm(agent.name)}|${norm(office)}`;
}

export function dealId(mlsNumber: string, agentKey: string): string {
  return `${mlsNumber}:${agentKey}`;
}

export function isDualAgency(row: DealRow): boolean {
  const buyer = row.buyerAgents[0];
  const lister = row.listingAgent;
  if (!buyer || !lister) return false;
  if (buyer.memberId && lister.memberId) return buyer.memberId === lister.memberId;
  return buyer.name.trim().toLowerCase() === lister.name.trim().toLowerCase();
}

/**
 * FlexMLS's placeholder for a buyer's agent outside the MLS: name "Non Member
 * Licensee", card email non@non-member.com. Not a real contact.
 */
export function isPlaceholderAgent(name: string, email = ""): boolean {
  return /non[\s-]*member/i.test(name) || /@non-member\.com$/i.test(email.trim());
}

// ----------------------------------------------------- nightly / deal type ----

/** Yes → STR. No or blank → Second Home (Erik, 2026-12-23: blank means not allowed). */
export function dealTypeFrom(nightlyRental: string): DealType {
  const s = (nightlyRental || "").trim().toLowerCase();
  return ["yes", "y", "true", "allowed", "approved", "permitted"].includes(s) ? "str" : "second_home";
}

// ------------------------------------------------------------ addresses ----

const SUFFIXES: Record<string, string> = {
  drive: "dr", street: "st", road: "rd", lane: "ln", court: "ct", circle: "cir", avenue: "ave", trail: "trl",
  place: "pl", boulevard: "blvd", parkway: "pkwy", terrace: "ter", highway: "hwy", point: "pt", canyon: "cyn",
  north: "n", south: "s", east: "e", west: "w",
};

/**
 * Comparable street address: drops ", City, UT zip", unit words and
 * punctuation, abbreviates suffixes/directions.
 * "1364 W Stillwater Drive #R1092, Park City, UT 84060" → "1364 w stillwater dr r1092".
 */
export function normalizeAddress(address: string): string {
  const street = (address || "").split(",")[0].toLowerCase();
  return street
    .replace(/#/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((t) => t && !["unit", "apt", "ste", "suite", "no", "bldg"].includes(t))
    .map((t) => SUFFIXES[t] || t)
    .join(" ");
}

// ----------------------------------------------------------- dates/windows ----

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function withinLookback(isoDate: string, today: string, days: number): boolean {
  return Boolean(isoDate) && isoDate >= addDays(today, -days) && isoDate <= today;
}

// -------------------------------------------------------------- templates ----

export type TemplateName = "Pending-STR" | "Pending-Second Home" | "Closed-STR follow-up" | "Closed-Second Home follow-up";

export function templateFor(stage: "pending" | "closed", type: DealType): TemplateName {
  if (stage === "pending") return type === "str" ? "Pending-STR" : "Pending-Second Home";
  return type === "str" ? "Closed-STR follow-up" : "Closed-Second Home follow-up";
}

export function formatUsd(n: number | null | undefined): string {
  return n ? `$${Math.round(n).toLocaleString("en-US")}` : "—";
}

export function taskSubject(template: TemplateName, deal: Pick<DealRecord, "address" | "mls_number">): string {
  return `${template} — ${deal.address} · MLS ${deal.mls_number}`;
}

/**
 * Task body. Everything Erik needs while writing the email is here, including
 * the co-buyer's-agent and dual-agency notes (his call, 2026-12-28). Contains
 * the LIST price only — there is no sold price anywhere in a DealRecord.
 */
export function taskBody(template: TemplateName, deal: DealRecord): string {
  const lines = [
    `Use HubSpot template: ${template}`,
    `Property: ${deal.address}${deal.city ? `, ${deal.city}` : ""} · MLS ${deal.mls_number}`,
    `Buyer's agent: ${deal.buyer_agent_name}${deal.buyer_agent_email ? ` · ${deal.buyer_agent_email}` : ""}${
      deal.buyer_agent_phone ? ` · ${deal.buyer_agent_phone}` : ""
    }${deal.buyer_office ? ` · ${deal.buyer_office}` : ""}`,
  ];
  if (deal.co_buyer_agent_name) {
    lines.push(`Co-buyer agent: ${deal.co_buyer_agent_name}${deal.co_buyer_agent_email ? ` (${deal.co_buyer_agent_email})` : " (no email on file)"}`);
  }
  if (deal.dual_agency) lines.push("Dual agency: the buyer's agent is also the listing agent.");
  const nightlyUnknown = deal.deal_type === "second_home" && !deal.nightly_rental_raw && /^none/.test(deal.nightly_rental_source || "");
  lines.push(
    deal.deal_type === "str"
      ? "Type: STR (nightly rental allowed)"
      : nightlyUnknown
        ? "Type: Second home — nightly rental NOT on file (treated as not allowed); check the MLS listing"
        : "Type: Second home",
  );
  if (deal.deal_type === "str") {
    lines.push(deal.pre_url ? `Evaluation: ${deal.pre_url}` : `Evaluation: ${deal.evaluation_status ? `exists (${deal.evaluation_status}), not approved — no link` : "none on file"}`);
  }
  lines.push(`List price: ${formatUsd(deal.list_price)}`);
  if (deal.pending_date) lines.push(`Under contract since: ${deal.pending_date}`);
  if (template.startsWith("Closed") && deal.closed_date) lines.push(`Closed: ${deal.closed_date}`);
  lines.push(`Deal: ${deal.deal_id}`);
  return lines.join("\n");
}

// ------------------------------------------------------------ reply rule ----

export type ClosingDecision =
  | { action: "log_reply"; note: string } // replied after the pending task → no task
  | { action: "create_closing_task" } // no reply, pending task completed
  | { action: "update_pending_task" } // no reply, pending task still open
  | { action: "no_email" }; // can't check, can't task

/**
 * Erik's closing rules (2026-12-23):
 *   reply after the pending task was created → no new task, log it
 *     (wins even when the pending task is still open: task untouched, flagged)
 *   no reply + pending task completed        → create a closing follow-up task
 *   no reply + pending task still open       → switch that task to the closing template
 */
export function decideClosing(input: {
  hasEmail: boolean;
  lastRepliedAt: string | null;
  pendingTaskCreatedAt: string | null;
  pendingTaskOpen: boolean;
}): ClosingDecision {
  if (!input.hasEmail) return { action: "no_email" };
  const replied =
    Boolean(input.lastRepliedAt) &&
    (!input.pendingTaskCreatedAt || Date.parse(input.lastRepliedAt as string) > Date.parse(input.pendingTaskCreatedAt));
  if (replied) {
    return {
      action: "log_reply",
      note: input.pendingTaskOpen ? "replied — pending task left open as-is (flag)" : "replied — no new task",
    };
  }
  return input.pendingTaskOpen ? { action: "update_pending_task" } : { action: "create_closing_task" };
}

// ---------------------------------------------------------- daily planning ----

export type PlanInput = {
  today: string; // ISO date, Mountain Time
  pendingRows: DealRow[];
  pendingComplete: boolean;
  closedRows: DealRow[];
  closedComplete: boolean;
  deals: DealRecord[];
  minListPrice: number;
  lookbackDays: number;
  /** Date of the last successful run, if any (exits are only inferred when it was recent). */
  lastRunDate: string | null;
};

export type PlanResult = {
  /** Untracked pendings inside the lookback that pass the price filter → new deals. */
  newPendings: DealRow[];
  /** Same window, list < minimum (counted for the summary; NOT tracked). */
  filteredOut: DealRow[];
  /** Pendings with no buyer's agent on the row (can't key a deal). */
  noBuyerAgent: DealRow[];
  /** Tracked pending deals that are still pending (refresh last_seen_at). */
  stillPending: Array<{ deal: DealRecord; row: DealRow }>;
  /** Exited deals pending again with the same buyer's agent. */
  reopened: Array<{ deal: DealRecord; row: DealRow }>;
  /** Tracked pending deals that closed today-ish. */
  closings: Array<{ deal: DealRecord; row: DealRow; agentChanged: boolean }>;
  /** Tracked pending deals that left pending without closing. */
  exits: DealRecord[];
  /** Closed rows with no tracked deal. */
  untrackedClosings: DealRow[];
  /** Why exits were not inferred this run, if they weren't. */
  exitsSkippedReason: string;
};

export function planRun(input: PlanInput): PlanResult {
  const { today, minListPrice, lookbackDays } = input;
  const byId = new Map(input.deals.map((d) => [d.deal_id, d]));
  const openByMls = new Map<string, DealRecord[]>();
  for (const d of input.deals) {
    if (d.status !== "pending") continue;
    openByMls.set(d.mls_number, [...(openByMls.get(d.mls_number) || []), d]);
  }

  const result: PlanResult = {
    newPendings: [],
    filteredOut: [],
    noBuyerAgent: [],
    stillPending: [],
    reopened: [],
    closings: [],
    exits: [],
    untrackedClosings: [],
    exitsSkippedReason: "",
  };

  const seenPendingIds = new Set<string>();
  const noKeyMls = new Set<string>();
  for (const row of input.pendingRows) {
    if (row.status !== "pending") continue;
    const key = buyerAgentKey(row.buyerAgents[0] || null, row.buyerOffice);
    const existing = key ? byId.get(dealId(row.mlsNumber, key)) : undefined;

    if (existing) {
      seenPendingIds.add(existing.deal_id);
      if (existing.status === "pending") result.stillPending.push({ deal: existing, row });
      else if (existing.status === "exited") result.reopened.push({ deal: existing, row });
      continue; // closed deals don't come back
    }
    if (!key) {
      // Can't key a deal without a buyer's agent. Also protects any open deal
      // on this MLS # from being read as an exit while the field is blank.
      noKeyMls.add(row.mlsNumber);
      if (withinLookback(row.statusChangeDate, today, lookbackDays)) result.noBuyerAgent.push(row);
      continue;
    }
    // Not tracked: enters if it went pending inside the lookback window — or
    // if this MLS # is already tracked under a different buyer's agent (a new
    // buyer's agent is a new deal, even though the status date didn't move).
    const agentSwitched = openByMls.has(row.mlsNumber);
    if (!agentSwitched && !withinLookback(row.statusChangeDate, today, lookbackDays)) continue;
    // The price filter only decides ENTRY. LIST price, never sold.
    if (row.listPrice === null || row.listPrice < minListPrice) {
      result.filteredOut.push(row);
      continue;
    }
    result.newPendings.push(row);
  }

  const closedMls = new Set<string>();
  for (const row of input.closedRows) {
    if (row.status !== "closed") continue;
    closedMls.add(row.mlsNumber);
    const open = openByMls.get(row.mlsNumber) || [];
    if (open.length === 0) {
      const alreadyClosed = input.deals.some((d) => d.mls_number === row.mlsNumber && d.status === "closed");
      if (!alreadyClosed) result.untrackedClosings.push(row);
      continue;
    }
    // Same sale: prefer the deal with the same buyer's agent; otherwise the
    // most recent pending deal on this MLS # (agent corrected at close).
    const key = buyerAgentKey(row.buyerAgents[0] || null, row.buyerOffice);
    const match = open.find((d) => d.buyer_agent_key === key);
    const deal = match || [...open].sort((a, b) => (b.first_seen_at || "").localeCompare(a.first_seen_at || ""))[0];
    result.closings.push({ deal, row, agentChanged: !match });
  }

  // Exits: an open deal missing from BOTH grids left pending (back to Active,
  // withdrawn, expired, cancelled — all cancel the task). Only safe to infer
  // when both grids were read completely and the last run was recent enough
  // that a closing couldn't have aged out of the 7-day Closed search.
  if (!input.pendingComplete || !input.closedComplete) {
    result.exitsSkippedReason = "a grid did not load completely";
  } else if (input.lastRunDate && input.lastRunDate < addDays(today, -6)) {
    result.exitsSkippedReason = `last successful run was ${input.lastRunDate} (more than 6 days ago)`;
  } else {
    for (const d of input.deals) {
      if (d.status !== "pending") continue;
      if (seenPendingIds.has(d.deal_id)) continue;
      if (closedMls.has(d.mls_number)) continue;
      if (noKeyMls.has(d.mls_number)) continue;
      // Still pending on the grid under a different buyer's agent → that's a
      // new deal (handled above) and this one has exited.
      result.exits.push(d);
    }
  }
  return result;
}

// ------------------------------------------------------------------ CSV ----

export const CSV_COLUMNS = [
  "run_date",
  "event",
  "mls_number",
  "address",
  "area",
  "deal_type",
  "nightly_rental_raw",
  "nightly_rental_source",
  "list_price",
  "pending_date",
  "closed_date",
  "buyer_agent_name",
  "buyer_agent_email",
  "buyer_agent_phone",
  "buyer_office",
  "co_buyer_agent",
  "dual_agency",
  "listing_agent",
  "evaluation",
  "pre_url",
  "hubspot_contact",
  "reply_check",
  "would_action",
  "would_template",
  "would_subject",
  "would_body",
] as const;

export type CsvRow = Partial<Record<(typeof CSV_COLUMNS)[number], string>>;

function csvEscape(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function toCsv(rows: CsvRow[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const row of rows) lines.push(CSV_COLUMNS.map((c) => csvEscape(row[c] ?? "")).join(","));
  return `${lines.join("\n")}\n`;
}

// ------------------------------------------------------------ evaluations ----

type EvalSheetRow = Record<string, unknown>;

/**
 * Same rule as open-house-tracker-lib's pickEvaluation, but returns the row
 * (we need its Eval ID): an approved version wins even when a later version
 * exists (guards the V2-over-V3 approve bug, HANDOFF 2026-09-11); otherwise
 * the newest version.
 */
export function pickEvalRow(rows: EvalSheetRow[]): EvalSheetRow | null {
  if (rows.length === 0) return null;
  const num = (v: unknown) => Number(String(v ?? "").replace(/[^0-9.-]/g, "")) || 0;
  const byVersion = [...rows].sort((a, b) => num(b.Version) - num(a.Version));
  return byVersion.find((r) => String(r.Status) === "approved") || byVersion[0];
}

// ---------------------------------------------------------- Slack summary ----

export type SummaryLine = { text: string };

export type SummaryInput = {
  today: string;
  dryRunDay: number | null; // 1-based day of the dry run, null when unknown
  dryRunUntil: string;
  minListPrice: number;
  grids: { pending: { collected: number; expected: number }; closed: { collected: number; expected: number } };
  wouldCreate: string[]; // one line per would-be task
  closings: string[];
  exits: string[];
  missingEmail: string[];
  noBuyerAgent: string[];
  filteredOutCount: number;
  untrackedClosings: string[];
  warnings: string[];
  csvPath: string;
  newCounts: { str: number; secondHome: number };
};

function capped(lines: string[], max: number): string[] {
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max), `…and ${lines.length - max} more (see CSV)`];
}

export function buildSummary(s: SummaryInput): string {
  const day = s.dryRunDay ? ` · day ${s.dryRunDay}` : "";
  const out: string[] = [
    `*Deal watcher — DRY RUN — ${s.today}*${day} (runs through ${s.dryRunUntil}; nothing written to HubSpot)`,
    `New pendings: *${s.newCounts.str + s.newCounts.secondHome}* (STR ${s.newCounts.str} · Second home ${s.newCounts.secondHome})` +
      ` · Filtered out (list < ${formatUsd(s.minListPrice)}): *${s.filteredOutCount}*` +
      ` · Closings: *${s.closings.length}* · Left pending: *${s.exits.length}*`,
  ];
  if (s.warnings.length) out.push("", "*⚠️ Warnings*", ...s.warnings.map((w) => `• ${w}`));
  out.push("", "*Tasks that WOULD be created*", ...(s.wouldCreate.length ? capped(s.wouldCreate, 30).map((l) => `• ${l}`) : ["• none"]));
  if (s.closings.length) out.push("", "*Closings (reply check)*", ...capped(s.closings, 30).map((l) => `• ${l}`));
  if (s.exits.length) out.push("", "*Left pending without closing (task would be cancelled)*", ...capped(s.exits, 20).map((l) => `• ${l}`));
  if (s.missingEmail.length) out.push("", "*⚠️ No buyer's-agent email — no task possible*", ...capped(s.missingEmail, 20).map((l) => `• ${l}`));
  if (s.noBuyerAgent.length) out.push("", "*⚠️ Pending with no buyer's agent on the MLS row*", ...capped(s.noBuyerAgent, 20).map((l) => `• ${l}`));
  if (s.untrackedClosings.length) {
    out.push("", `*Untracked closings (no pending on record — no task): ${s.untrackedClosings.length}*`, ...capped(s.untrackedClosings, 10).map((l) => `• ${l}`));
  }
  out.push(
    "",
    `_Grids: Deals UC ${s.grids.pending.collected}/${s.grids.pending.expected} · Deals Closed ${s.grids.closed.collected}/${s.grids.closed.expected} · CSV ${s.csvPath}_`,
  );
  return out.join("\n");
}
