/**
 * Deal watcher — daily Under Contract/Pending → Closed tracker for the
 * BUYER'S agent. Step A: DRY RUN ONLY.
 *
 * Reads two FlexMLS saved searches built under Erik's login —
 *   "Deals UC"     Pending/Under Contract, our areas, NO date filter
 *   "Deals Closed" Closed in the last 7 days
 * — on its OWN browser profile (.playwright/flexmls-deals-profile), so it never
 * touches the always-on watcher. Keeps one row per deal (MLS # + buyer's
 * agent) in public.deals, writes data/deals/<date>.csv, and posts a summary to
 * #team-pre-requests of what it WOULD do in HubSpot. In Step A it only READS
 * HubSpot (contact lookup + hs_sales_email_last_replied); live task creation
 * (DEALS_LIVE=true) is Step B and is refused here.
 *
 * Separate from watch-mls.ts and the approve handler by design: it imports
 * neither and changes neither.
 *
 * Scheduled by launchd at 05:30 MT (deploy/launchd/com.longitude.pre-bot.deals.plist),
 * before the watcher's 07:00–19:00 scan window.
 *
 * Usage:
 *   npx tsx scripts/deal-watcher.ts            # the scheduled dry run
 *   npx tsx scripts/deal-watcher.ts --login    # headed sign-in; type the 2FA code in the window, then exit
 *   npx tsx scripts/deal-watcher.ts --no-slack --no-db   # read + CSV only
 *   npx tsx scripts/deal-watcher.ts --today 2026-12-29   # pretend date (testing)
 *
 * Env: MIN_LIST_PRICE (default 1000000), DEALS_DRY_RUN_UNTIL (required, ISO
 * date), DEALS_SLACK_CHANNEL_ID (default #team-pre-requests), FLEXMLS_HEADLESS.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { BrowserContext } from "playwright";

import {
  CLOSED_COLUMNS,
  PENDING_COLUMNS,
  buildSummary,
  buyerAgentKey,
  dealId,
  dealTypeFrom,
  decideClosing,
  formatUsd,
  isDualAgency,
  isPlaceholderAgent,
  nightlyRentalColumn,
  normalizeAddress,
  parseDealRow,
  pickEvalRow,
  planRun,
  taskBody,
  taskSubject,
  templateFor,
  toCsv,
  type CsvRow,
  type DealRecord,
  type DealRow,
} from "./deal-watcher-lib.ts";
import type { RawGridRow } from "./flexmls-session.ts";

const repoRoot = resolve(import.meta.dirname, "..");

// Same minimal loader as the other by-hand scripts. Must run before the
// Supabase / Slack modules load — they read credentials at import time — so
// those are imported dynamically below.
try {
  for (const line of readFileSync(resolve(repoRoot, ".env"), "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0 && !line.trimStart().startsWith("#")) {
      const key = line.slice(0, i).trim();
      if (!process.env[key]) process.env[key] = line.slice(i + 1).trim();
    }
  }
} catch {
  /* env supplied by the environment instead */
}

function argValue(flag: string) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const args = {
  login: process.argv.includes("--login"),
  noSlack: process.argv.includes("--no-slack"),
  noDb: process.argv.includes("--no-db"),
  today: argValue("--today"),
};

const CHANNEL = process.env.DEALS_SLACK_CHANNEL_ID || "C0BEZ3SURHB"; // #team-pre-requests
const MIN_LIST_PRICE = Number(process.env.MIN_LIST_PRICE || 1_000_000);
const LOOKBACK_DAYS = 7;
const UC_SEARCH = process.env.DEALS_UC_SEARCH || "Deals UC";
const CLOSED_SEARCH = process.env.DEALS_CLOSED_SEARCH || "Deals Closed";
const PROFILE_DIR = resolve(repoRoot, ".playwright/flexmls-deals-profile");
const DATA_DIR = resolve(repoRoot, "data/deals");
const RUNS_DIR = resolve(DATA_DIR, "runs");
const MAX_CARD_LOOKUPS = 80;

const runStamp = new Date().toISOString().replace(/[:.]/g, "-");

function log(message: string) {
  console.log(`[${new Date().toISOString()}] deal-watcher: ${message}`);
}

function mountainToday(): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(new Date());
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

type RunRecord = {
  date: string;
  startedAt: string;
  finishedAt?: string;
  ok: boolean;
  error?: string;
  counts?: Record<string, number>;
  grids?: Record<string, { collected: number; expected: number; complete: boolean }>;
};

async function lastSuccessfulRun(before: string): Promise<string | null> {
  const files = await readdir(RUNS_DIR).catch(() => [] as string[]);
  const dates: string[] = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const rec = JSON.parse(await readFile(resolve(RUNS_DIR, f), "utf8").catch(() => "{}")) as RunRecord;
    if (rec.ok && rec.date && rec.date < before) dates.push(rec.date);
  }
  return dates.sort().at(-1) || null;
}

async function firstRunDate(): Promise<string | null> {
  const files = (await readdir(RUNS_DIR).catch(() => [] as string[])).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  return files[0]?.slice(0, 10) || null;
}

async function writeRunRecord(rec: RunRecord) {
  // A --no-db rehearsal saved nothing, so it must not count as a run: run records
  // drive the exit check (last successful run) and the dry-run day number.
  if (args.noDb) {
    log(`(--no-db) rehearsal — no run record written`);
    return;
  }
  await mkdir(RUNS_DIR, { recursive: true });
  // A failure never overwrites the day's successful record.
  const name = rec.ok ? `${rec.date}.json` : `${rec.date}-failed-${runStamp}.json`;
  await writeFile(resolve(RUNS_DIR, name), JSON.stringify(rec, null, 2));
}

async function slackPost(message: string) {
  if (args.noSlack) {
    log(`(--no-slack) would post to ${CHANNEL}:\n${message}`);
    return;
  }
  const { post } = await import("./slack.ts");
  await post(CHANNEL, message);
}

async function readDeals(): Promise<DealRecord[]> {
  const { supabase } = await import("./supabase.ts");
  const rows: DealRecord[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("deals").select("*").order("deal_id").range(from, from + 999);
    if (error) throw new Error(`Supabase read error (deals): ${error.message}. Has sql/2026-12-28-deals.sql been run?`);
    rows.push(...((data ?? []) as DealRecord[]));
    if ((data ?? []).length < 1000) break;
  }
  return rows;
}

async function upsertDeals(rows: DealRecord[]) {
  if (rows.length === 0) return;
  const { supabase } = await import("./supabase.ts");
  // One row per deal_id: Postgres rejects an upsert that touches a row twice.
  const unique = Array.from(new Map(rows.map((r) => [r.deal_id, r])).values());
  const stamped = unique.map((r) => ({ ...r, updated_at: new Date().toISOString() }));
  const { error } = await supabase.from("deals").upsert(stamped, { onConflict: "deal_id" });
  if (error) throw new Error(`Supabase upsert error (deals): ${error.message}`);
}

async function main() {
  const today = args.today || mountainToday();
  const startedAt = new Date().toISOString();

  if ((process.env.DEALS_LIVE || "").toLowerCase() === "true") {
    throw new Error("DEALS_LIVE=true asks for live HubSpot task creation — that is Step B and is not built yet.");
  }
  const dryRunUntil = process.env.DEALS_DRY_RUN_UNTIL || "";
  if (!args.login && !/^\d{4}-\d{2}-\d{2}$/.test(dryRunUntil)) {
    throw new Error("Set DEALS_DRY_RUN_UNTIL=YYYY-MM-DD in .env (the last day of the Step A dry run).");
  }

  // --- The dry run stops itself after its week, once, with a note -----------
  if (!args.login && today > dryRunUntil) {
    const flag = resolve(DATA_DIR, "dry-run-complete.json");
    if (!existsSync(flag)) {
      await slackPost(
        `*Deal watcher — dry run finished* (ran through ${dryRunUntil}). Paused for review; it will not run again until Step B is turned on. CSVs: data/deals/ on the Mini.`,
      );
      await mkdir(DATA_DIR, { recursive: true });
      await writeFile(flag, JSON.stringify({ at: new Date().toISOString(), dryRunUntil }, null, 2));
    }
    log(`dry run ended ${dryRunUntil}; nothing to do`);
    return;
  }

  const { launchConfiguredPersistentContext } = await import("./browser-runtime.ts");
  const session = await import("./flexmls-session.ts");
  session.configureFlexSession({
    log,
    diagDir: resolve(repoRoot, "data/inbox/deal-watcher", runStamp),
    twoFactor: args.login ? "wait" : "fail",
  });

  const headless = !args.login && (process.env.FLEXMLS_HEADLESS || "false").toLowerCase() === "true";
  const managed = await launchConfiguredPersistentContext({
    backend: "local",
    persistentDir: PROFILE_DIR,
    headless,
    viewport: { width: 1440, height: 960 },
    label: "flexmls-deals",
  });
  const context: BrowserContext = managed.context;

  try {
    let page = context.pages()[0] || (await context.newPage());
    try {
      page = await session.loginIfNeeded(page);
    } catch (error) {
      if (error instanceof session.TwoFactorRequiredError) {
        await slackPost(
          `⚠️ *Deal watcher is blocked on a FlexMLS security code* ${error.phoneSuffix ? `(texted to the number ending ${error.phoneSuffix})` : ""}. ` +
            "Nothing was read today. On the Mini, run `npx tsx scripts/deal-watcher.ts --login` and type the code in the window that opens — please don't post the code in Slack.",
        );
      }
      throw error;
    }
    if (args.login) {
      log("signed in — this profile is ready for the scheduled run");
      return;
    }

    // --- What we already know -------------------------------------------
    const { readSheet } = await import("./sheets.ts");
    const [deals, listings, evaluations] = await Promise.all([
      readDeals().catch((error) => {
        // --no-db is a read-only rehearsal: it can run before the migration.
        if (!args.noDb) throw error;
        log(`(--no-db) deals table unreadable, treating as empty: ${error instanceof Error ? error.message : String(error)}`);
        return [] as DealRecord[];
      }),
      readSheet("Listings") as Promise<Record<string, unknown>[]>,
      readSheet("Evaluations") as Promise<Record<string, unknown>[]>,
    ]);
    log(`loaded ${deals.length} deals, ${listings.length} listings, ${evaluations.length} evaluations`);
    const dealById = new Map(deals.map((d) => [d.deal_id, d]));
    const openMls = new Set(deals.filter((d) => d.status === "pending").map((d) => d.mls_number));

    // --- Read the grids; business cards while each row is on screen -------
    const cards = new Map<string, { email: string; phone: string }>();
    let cardLookups = 0;
    const lookupCard = async (surface: Parameters<typeof session.resolveBusinessCard>[0], memberId: string, listingTechId: string) => {
      if (!memberId || cards.has(memberId) || cardLookups >= MAX_CARD_LOOKUPS) return;
      cardLookups += 1;
      cards.set(memberId, await session.resolveBusinessCard(surface, memberId, listingTechId));
    };
    const trackedEmail = (row: DealRow) => {
      const key = buyerAgentKey(row.buyerAgents[0] || null, row.buyerOffice);
      return key ? text(dealById.get(dealId(row.mlsNumber, key))?.buyer_agent_email) : "";
    };

    const readGrid = async (name: string, kind: "pending" | "closed") => {
      const { surface } = await session.openSavedSearch(page, name);
      const labels = await session.readColumnLabels(surface);
      const nightlyCol = nightlyRentalColumn(labels);
      const columns = [...(kind === "pending" ? PENDING_COLUMNS : CLOSED_COLUMNS), ...(nightlyCol ? [nightlyCol] : [])];
      const rows: DealRow[] = [];
      const collected = await session.collectGridRows(surface, columns, async (raw: RawGridRow) => {
        const row = parseDealRow(raw, kind, nightlyCol);
        rows.push(row);
        // Cards only where they can matter: a row that may become a deal, or a
        // tracked deal that still has no email. Primary + co-buyer agent.
        const mayEnter =
          kind === "pending" &&
          (row.listPrice ?? 0) >= MIN_LIST_PRICE &&
          (openMls.has(row.mlsNumber) || row.statusChangeDate >= addDaysIso(today, -LOOKBACK_DAYS));
        const trackedNoEmail = openMls.has(row.mlsNumber) && !trackedEmail(row);
        if ((mayEnter && !trackedEmail(row)) || trackedNoEmail) {
          for (const agent of row.buyerAgents.slice(0, 2)) await lookupCard(surface, agent.memberId, agent.listingTechId);
        }
      });
      log(`${name}: ${collected.rows.length}/${collected.expected}${nightlyCol ? ` (nightly rental column: ${labels[nightlyCol]})` : " (no nightly rental column — using Supabase)"}`);
      return { rows, collected, nightlyCol };
    };

    const uc = await readGrid(UC_SEARCH, "pending");
    const closed = await readGrid(CLOSED_SEARCH, "closed");
    log(`business cards looked up: ${cardLookups}${cardLookups >= MAX_CARD_LOOKUPS ? " (cap reached)" : ""}`);

    // --- Plan --------------------------------------------------------------
    const lastRunDate = await lastSuccessfulRun(today);
    const plan = planRun({
      today,
      pendingRows: uc.rows,
      pendingComplete: uc.collected.complete,
      closedRows: closed.rows,
      closedComplete: closed.collected.complete,
      deals,
      minListPrice: MIN_LIST_PRICE,
      lookbackDays: LOOKBACK_DAYS,
      lastRunDate,
    });

    // --- Lookups shared by the record builders --------------------------------
    const { preSitePropertyUrl } = await import("./workflows/lib.ts");
    const { findContactByEmail } = await import("./hubspot.ts");
    const listingByMls = new Map(listings.map((l) => [text(l["MLS #"]), l]));
    const evalsByMls = new Map<string, Record<string, unknown>[]>();
    for (const e of evaluations) {
      const mls = text(e["MLS #"]);
      evalsByMls.set(mls, [...(evalsByMls.get(mls) || []), e]);
    }
    const evalMlsByAddress = new Map<string, string>();
    for (const l of listings) {
      const mls = text(l["MLS #"]);
      const addr = normalizeAddress(text(l.Address));
      if (addr && evalsByMls.has(mls) && !evalMlsByAddress.has(addr)) evalMlsByAddress.set(addr, mls);
    }
    const warnings: string[] = [];
    const contactCache = new Map<string, { id: string; lastReplied: string | null } | null>();
    const lookupContact = async (email: string) => {
      const key = email.toLowerCase();
      if (!contactCache.has(key)) {
        const c = await findContactByEmail(key, ["hs_sales_email_last_replied"]).catch((e) => {
          warnings.push(`HubSpot lookup failed for ${key}: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        });
        contactCache.set(key, c ? { id: c.id, lastReplied: c.properties.hs_sales_email_last_replied || null } : null);
      }
      return contactCache.get(key) || null;
    };

    if (!uc.collected.complete) warnings.push(`Deals UC loaded ${uc.collected.rows.length}/${uc.collected.expected} — exits were not inferred.`);
    if (!closed.collected.complete) warnings.push(`Deals Closed loaded ${closed.collected.rows.length}/${closed.collected.expected}.`);
    if (plan.exitsSkippedReason && uc.collected.complete && closed.collected.complete) {
      warnings.push(`Exits not inferred: ${plan.exitsSkippedReason}.`);
    }
    if (cardLookups >= MAX_CARD_LOOKUPS) warnings.push(`Business-card lookups hit the cap (${MAX_CARD_LOOKUPS}); some emails may be missing.`);

    const now = new Date().toISOString();
    const changed: DealRecord[] = [];
    const csv: CsvRow[] = [];
    const wouldCreate: string[] = [];
    const closingLines: string[] = [];
    const exitLines: string[] = [];
    const missingEmail: string[] = [];
    const newCounts = { str: 0, secondHome: 0 };

    const nightlyFor = (row: DealRow) => {
      if (uc.nightlyCol || closed.nightlyCol) return { raw: row.nightlyRentalRaw, source: "flexmls" };
      const fromDb = text(listingByMls.get(row.mlsNumber)?.["STR Eligible"]);
      return { raw: fromDb, source: fromDb ? "supabase" : "none (blank → second home)" };
    };

    const evalFor = (row: DealRow) => {
      let mls = row.mlsNumber;
      let match = "mls";
      if (!evalsByMls.has(mls)) {
        const byAddr = evalMlsByAddress.get(normalizeAddress(row.address));
        if (!byAddr) return { id: null, status: null, preUrl: null, match: null };
        mls = byAddr;
        match = `address (MLS ${byAddr})`;
      }
      const chosen = pickEvalRow(evalsByMls.get(mls) || []);
      if (!chosen) return { id: null, status: null, preUrl: null, match: null };
      const status = text(chosen.Status);
      // The PRE page is live only once approved; never rebuilt from pdf_path.
      const preUrl = status === "approved" ? preSitePropertyUrl({ address: listingByMls.get(mls)?.Address, mlsNumber: mls }) : null;
      return { id: text(chosen["Eval ID"]) || null, status, preUrl, match };
    };

    const csvBase = (d: DealRecord, event: string): CsvRow => ({
      run_date: today,
      event,
      mls_number: d.mls_number,
      address: d.address,
      area: d.area || "",
      deal_type: d.deal_type === "str" ? "STR" : "Second home",
      nightly_rental_raw: d.nightly_rental_raw || "",
      nightly_rental_source: d.nightly_rental_source || "",
      list_price: d.list_price ? String(d.list_price) : "",
      pending_date: d.pending_date || "",
      closed_date: d.closed_date || "",
      buyer_agent_name: d.buyer_agent_name,
      buyer_agent_email: d.buyer_agent_email || "",
      buyer_agent_phone: d.buyer_agent_phone || "",
      buyer_office: d.buyer_office || "",
      co_buyer_agent: d.co_buyer_agent_name ? `${d.co_buyer_agent_name}${d.co_buyer_agent_email ? ` <${d.co_buyer_agent_email}>` : ""}` : "",
      dual_agency: d.dual_agency ? "yes" : "",
      listing_agent: d.listing_agent_name || "",
      evaluation: d.evaluation_status ? `${d.evaluation_status} (${d.eval_match})` : "",
      pre_url: d.pre_url || "",
    });

    const label = (d: DealRecord) => `${d.address} · MLS ${d.mls_number} — ${d.buyer_agent_name}${d.buyer_agent_email ? ` (${d.buyer_agent_email})` : ""}`;

    const recordFromRow = (row: DealRow): DealRecord => {
      const primary = row.buyerAgents[0];
      const co = row.buyerAgents[1];
      const key = buyerAgentKey(primary, row.buyerOffice);
      const nightly = nightlyFor(row);
      const type = dealTypeFrom(nightly.raw);
      const ev = type === "str" ? evalFor(row) : { id: null, status: null, preUrl: null, match: null };
      const placeholder = isPlaceholderAgent(primary.name, cards.get(primary.memberId)?.email);
      const card = placeholder ? undefined : cards.get(primary.memberId);
      const listing = listingByMls.get(row.mlsNumber);
      return {
        deal_id: dealId(row.mlsNumber, key),
        mls_number: row.mlsNumber,
        buyer_agent_key: key,
        buyer_agent_name: primary.name,
        buyer_agent_member_id: primary.memberId || null,
        buyer_agent_email: card?.email ? card.email.toLowerCase() : null,
        buyer_agent_phone: card?.phone || null,
        buyer_office: row.buyerOffice || null,
        co_buyer_agent_name: co?.name || null,
        co_buyer_agent_email: co ? cards.get(co.memberId)?.email?.toLowerCase() || null : null,
        listing_agent_name: row.listingAgent?.name || null,
        listing_agent_member_id: row.listingAgent?.memberId || null,
        listing_brokerage: row.listingBrokerage || null,
        dual_agency: isDualAgency(row),
        address: row.address,
        city: text(listing?.City) || null,
        area: row.area || null,
        subdivision: row.subdivision || null,
        property_type: row.propertyType || null,
        list_price: row.listPrice,
        nightly_rental_raw: nightly.raw || null,
        nightly_rental_source: nightly.source,
        deal_type: type,
        status: "pending",
        exit_reason: null,
        pending_date: row.statusChangeDate || null,
        closed_date: null,
        first_seen_at: now,
        last_seen_at: now,
        exited_at: null,
        evaluation_id: ev.id,
        evaluation_status: ev.status,
        pre_url: ev.preUrl,
        eval_match: ev.match,
        hubspot_contact_id: null,
        pending_task_id: null,
        pending_task_template: templateFor("pending", type),
        pending_task_created_at: null,
        pending_task_cancelled_at: null,
        closing_task_id: null,
        closing_task_template: null,
        closing_task_created_at: null,
        reply_checked_at: null,
        reply_check_result: null,
        last_replied_at: null,
        min_list_price_at_entry: MIN_LIST_PRICE,
        mode: "dry_run",
      };
    };

    // New pendings → would create the pending task.
    for (const row of plan.newPendings) {
      const d = recordFromRow(row);
      if (d.deal_type === "str") newCounts.str += 1;
      else newCounts.secondHome += 1;
      const template = templateFor("pending", d.deal_type);
      const nightlyNote = d.deal_type === "second_home" && !d.nightly_rental_raw ? " · ⚠️ nightly rental not on file → second home" : "";
      const placeholderNote = isPlaceholderAgent(d.buyer_agent_name) ? " — out-of-MLS buyer's agent (Non Member Licensee), no contact info" : "";
      let contactNote = "";
      if (d.buyer_agent_email) {
        const contact = await lookupContact(d.buyer_agent_email);
        d.hubspot_contact_id = contact?.id || null;
        contactNote = contact ? "existing" : "new (would create)";
        wouldCreate.push(`*${template}* — ${label(d)}${d.pre_url ? ` · <${d.pre_url}|PRE>` : ""}${d.co_buyer_agent_name ? ` · +co-agent ${d.co_buyer_agent_name}` : ""}${d.dual_agency ? " · dual agency" : ""}${nightlyNote}`);
      } else {
        missingEmail.push(`${template} — ${label(d)} · ${d.buyer_office || "office unknown"}${placeholderNote}${nightlyNote}`);
      }
      changed.push(d);
      csv.push({
        ...csvBase(d, "new_pending"),
        hubspot_contact: contactNote,
        would_action: d.buyer_agent_email ? "create pending task" : "none — no email (Slack alert)",
        would_template: template,
        would_subject: taskSubject(template, d),
        would_body: taskBody(template, d),
      });
    }

    for (const row of plan.filteredOut) {
      csv.push({
        run_date: today,
        event: "filtered_out",
        mls_number: row.mlsNumber,
        address: row.address,
        area: row.area,
        list_price: row.listPrice ? String(row.listPrice) : "",
        pending_date: row.statusChangeDate,
        buyer_agent_name: row.buyerAgents[0]?.name || "",
        would_action: `none — list price below ${formatUsd(MIN_LIST_PRICE)}`,
      });
    }

    // Still pending → refresh; fill an email/phone found today.
    for (const { deal, row } of plan.stillPending) {
      const card = cards.get(row.buyerAgents[0]?.memberId || "");
      const next = { ...deal, last_seen_at: now };
      if (!next.buyer_agent_email && card?.email) next.buyer_agent_email = card.email.toLowerCase();
      if (!next.buyer_agent_phone && card?.phone) next.buyer_agent_phone = card.phone;
      changed.push(next);
    }

    // Pending again with the same buyer's agent → a fresh pending task.
    for (const { deal, row } of plan.reopened) {
      const next: DealRecord = {
        ...deal,
        status: "pending",
        exit_reason: null,
        exited_at: null,
        last_seen_at: now,
        pending_date: row.statusChangeDate || deal.pending_date,
        pending_task_id: null,
        pending_task_created_at: null,
        pending_task_cancelled_at: null,
      };
      changed.push(next);
      const template = templateFor("pending", next.deal_type);
      wouldCreate.push(`*${template}* (pending again) — ${label(next)}`);
      csv.push({ ...csvBase(next, "reopened"), would_action: "create pending task", would_template: template, would_subject: taskSubject(template, next), would_body: taskBody(template, next) });
    }

    // Closings → reply rule.
    for (const { deal, row, agentChanged } of plan.closings) {
      const next: DealRecord = { ...deal, status: "closed", closed_date: row.closedDate || today, last_seen_at: now };
      if (!next.buyer_agent_email) {
        const card = cards.get(row.buyerAgents[0]?.memberId || "");
        if (card?.email) next.buyer_agent_email = card.email.toLowerCase();
      }
      const contact = next.buyer_agent_email ? await lookupContact(next.buyer_agent_email) : null;
      // Dry run: no real pending task exists, so measure replies from when the
      // deal was first seen and treat the would-be task as still open.
      const decision = decideClosing({
        hasEmail: Boolean(next.buyer_agent_email),
        lastRepliedAt: contact?.lastReplied || null,
        pendingTaskCreatedAt: next.pending_task_created_at || next.first_seen_at,
        pendingTaskOpen: true,
      });
      next.reply_checked_at = now;
      next.last_replied_at = contact?.lastReplied || null;
      next.hubspot_contact_id = contact?.id || next.hubspot_contact_id;
      const closingTemplate = templateFor("closed", next.deal_type);
      let action = "";
      if (decision.action === "log_reply") {
        next.reply_check_result = "replied";
        action = `no task — ${decision.note} (${contact?.lastReplied})`;
      } else if (decision.action === "update_pending_task") {
        next.reply_check_result = "no_reply_task_open";
        next.closing_task_template = closingTemplate;
        action = `switch the open pending task to ${closingTemplate}`;
      } else if (decision.action === "create_closing_task") {
        next.reply_check_result = "no_reply_task_completed";
        next.closing_task_template = closingTemplate;
        action = `create ${closingTemplate}`;
      } else {
        next.reply_check_result = "no_email";
        action = "none — no buyer's-agent email";
        missingEmail.push(`${closingTemplate} — ${label(next)}`);
      }
      const changeNote = agentChanged ? ` · ⚠️ buyer's agent on the Closed row is ${row.buyerAgents[0]?.name || "blank"}` : "";
      closingLines.push(`${label(next)} — ${action}${changeNote}`);
      changed.push(next);
      csv.push({
        ...csvBase(next, "closing"),
        hubspot_contact: contact ? "existing" : next.buyer_agent_email ? "not in HubSpot" : "",
        reply_check: contact?.lastReplied ? `last replied ${contact.lastReplied}` : "no reply on record",
        would_action: action + changeNote,
        would_template: next.closing_task_template || "",
        would_subject: next.closing_task_template ? taskSubject(closingTemplate, next) : "",
        would_body: next.closing_task_template ? taskBody(closingTemplate, next) : "",
      });
    }

    // Exits → would cancel the pending task.
    for (const deal of plan.exits) {
      const next: DealRecord = {
        ...deal,
        status: "exited",
        exited_at: now,
        exit_reason: "left pending without closing (back to Active, withdrawn, expired or cancelled)",
      };
      changed.push(next);
      exitLines.push(label(next));
      csv.push({ ...csvBase(next, "exit"), would_action: "cancel pending task (COMPLETED + [CANCELLED – back to Active] prefix)" });
    }

    for (const row of plan.untrackedClosings) {
      csv.push({ run_date: today, event: "untracked_closing", mls_number: row.mlsNumber, address: row.address, area: row.area, closed_date: row.closedDate, buyer_agent_name: row.buyerAgents[0]?.name || "", would_action: "none — no pending on record" });
    }
    for (const row of plan.noBuyerAgent) {
      csv.push({ run_date: today, event: "no_buyer_agent", mls_number: row.mlsNumber, address: row.address, area: row.area, pending_date: row.statusChangeDate, would_action: "none — no buyer's agent on the MLS row" });
    }

    // --- Write ------------------------------------------------------------
    await mkdir(DATA_DIR, { recursive: true });
    // A rehearsal never overwrites the real day's CSV.
    const csvPath = resolve(DATA_DIR, args.noDb ? `${today}.rehearsal.csv` : `${today}.csv`);
    await writeFile(csvPath, toCsv(csv));
    if (!args.noDb) await upsertDeals(changed);
    log(`wrote ${csv.length} CSV rows → ${csvPath}; ${args.noDb ? "(--no-db) skipped" : `upserted ${changed.length}`} deals`);

    const first = (await firstRunDate()) || today;
    const dryRunDay = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${first}T12:00:00Z`)) / 86_400_000) + 1;
    await slackPost(
      buildSummary({
        today,
        dryRunDay,
        dryRunUntil,
        minListPrice: MIN_LIST_PRICE,
        grids: {
          pending: { collected: uc.collected.rows.length, expected: uc.collected.expected },
          closed: { collected: closed.collected.rows.length, expected: closed.collected.expected },
        },
        wouldCreate,
        closings: closingLines,
        exits: exitLines,
        missingEmail,
        noBuyerAgent: plan.noBuyerAgent.map((r) => `${r.address} · MLS ${r.mlsNumber}`),
        filteredOutCount: plan.filteredOut.length,
        untrackedClosings: plan.untrackedClosings.map((r) => `${r.address} · MLS ${r.mlsNumber} — ${r.buyerAgents[0]?.name || "no buyer's agent"}`),
        warnings,
        csvPath: `data/deals/${today}${args.noDb ? ".rehearsal" : ""}.csv`,
        newCounts,
      }),
    );

    await writeRunRecord({
      date: today,
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: true,
      counts: {
        newPendings: plan.newPendings.length,
        filteredOut: plan.filteredOut.length,
        closings: plan.closings.length,
        exits: plan.exits.length,
        untrackedClosings: plan.untrackedClosings.length,
        missingEmail: missingEmail.length,
        cardLookups,
      },
      grids: {
        uc: { collected: uc.collected.rows.length, expected: uc.collected.expected, complete: uc.collected.complete },
        closed: { collected: closed.collected.rows.length, expected: closed.collected.expected, complete: closed.collected.complete },
      },
    });
  } finally {
    await context.close().catch(() => {});
  }
}

function addDaysIso(isoDate: string, days: number) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  log(`FAILED: ${message}`);
  if (!args.login) {
    const today = args.today || mountainToday();
    await writeRunRecord({ date: today, startedAt: new Date().toISOString(), ok: false, error: message }).catch(() => {});
    if (!/security code/.test(message)) {
      await slackPost(`⚠️ *Deal watcher failed* (${today}): ${message.slice(0, 500)}`).catch(() => {});
    }
  }
  process.exit(1);
});
