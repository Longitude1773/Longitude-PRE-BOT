/**
 * Owner leads ("Way 2") — fill sale history into an assessor-derived sheet.
 *
 * Reads property addresses from a Google Sheet (column A), opens a FlexMLS
 * saved search of closed sales, matches each address to its most recent
 * closed MLS record, pulls the buyer's (selling) agent's email/phone from the
 * business-card popup, and writes back:
 *
 *   I  Most Recent Sale Date
 *   J  Sold amount
 *   K  Buying Agent      "Name (Office) · email · phone"
 *   M  Sale MLS #        (audit trail — lets you open the record)
 *
 * Addresses with no MLS closing get "no MLS sale found" in I (usually an
 * off-market sale; Utah does not publish prices). Non-empty I–K cells are left
 * alone unless --overwrite. A CSV copy goes to data/prospecting/.
 *
 * Standalone like stalled-outreach.ts: its OWN browser profile
 * (.playwright/flexmls-prospecting-profile), no watcher, no gateway, no
 * Supabase writes. First run needs one interactive 2FA — run it headed.
 *
 * Usage:
 *   npx tsx scripts/prospecting/owner-leads.ts --discover        # first page + column names only
 *   npx tsx scripts/prospecting/owner-leads.ts --dry-run         # full match, print, no sheet write
 *   npx tsx scripts/prospecting/owner-leads.ts                   # full run, writes the sheet
 *   Options: --sheet <id> --tab <name> --search-name "<saved search>" --overwrite --no-cards
 *            --date-col <col> --price-col <col> --buyer-col <col> --headless
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { BrowserContext } from "playwright";

import { launchConfiguredPersistentContext } from "../browser-runtime.ts";
import { batchUpdateSheetValues, getSheetValues } from "../google.ts";
import {
  configureFlexSession,
  dumpSurface,
  extractGenericRows,
  harvestVirtualGrid,
  log,
  loginIfNeeded,
  openSavedSearch,
  readColumnNames,
  readExpectedCount,
  repoRoot,
  resolveBusinessCard,
  type GenericGridRow,
} from "./flexmls-session.ts";

type Args = {
  discover: boolean;
  dryRun: boolean;
  overwrite: boolean;
  noCards: boolean;
  headless: boolean;
  sheetId: string;
  tab: string;
  searchName: string;
  dateCol: string;
  priceCol: string;
  buyerCol: string;
};

function parseArgs(argv: string[]): Args {
  const a: Args = {
    discover: false,
    dryRun: false,
    overwrite: false,
    noCards: false,
    headless: (process.env.FLEXMLS_HEADLESS || "false").toLowerCase() === "true",
    sheetId: "1pmrNZBvscnluwezezRH0WNbZq24RTy8ACIrp1SUZOug", // "Upper Norfolk Target Homes"
    tab: "Sheet1",
    searchName: "Sold Homes 2010 - present",
    dateCol: "",
    priceCol: "",
    buyerCol: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--discover") a.discover = true;
    else if (arg === "--dry-run") a.dryRun = true;
    else if (arg === "--overwrite") a.overwrite = true;
    else if (arg === "--no-cards") a.noCards = true;
    else if (arg === "--headless") a.headless = true;
    else if (arg === "--sheet") a.sheetId = argv[++i] || a.sheetId;
    else if (arg === "--tab") a.tab = argv[++i] || a.tab;
    else if (arg === "--search-name") a.searchName = (argv[++i] || a.searchName).trim();
    else if (arg === "--date-col") a.dateCol = argv[++i] || "";
    else if (arg === "--price-col") a.priceCol = argv[++i] || "";
    else if (arg === "--buyer-col") a.buyerCol = argv[++i] || "";
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
const diagDir = resolve(repoRoot, "data/inbox/owner-leads", runStamp);
configureFlexSession({ diagDir });

// --- address matching -----------------------------------------------------

const SUFFIXES: Record<string, string> = {
  AVENUE: "AVE", AV: "AVE", STREET: "ST", DRIVE: "DR", ROAD: "RD", LANE: "LN", COURT: "CT",
  CIRCLE: "CIR", PLACE: "PL", WAY: "WAY", TRAIL: "TRL", BOULEVARD: "BLVD", TERRACE: "TER",
};
const DIRECTIONS = new Set(["N", "S", "E", "W", "NORTH", "SOUTH", "EAST", "WEST"]);

// Words MLS and the assessor disagree on that never distinguish two houses
// here: the MLS writes "124 Upper Norfolk Avenue", the assessor "124 NORFOLK AVE".
const NOISE_WORDS = new Set(["UPPER", "LOWER"]);

/**
 * "310 Norfolk Avenue, Park City, UT 84060" and "310 NORFOLK AVE" → ["310 NORFOLK"].
 * Number + street name only: suffix, direction, unit and city are dropped,
 * because MLS and the assessor disagree on all of them. Multi-number MLS
 * addresses ("314-312 Norfolk Avenue 1 & 2", "945, 943 Norfolk") yield one key
 * per number.
 */
export function addressKeys(raw: string): string[] {
  const street = String(raw || "").split(/,(?!\s*\d)/)[0].toUpperCase().replace(/#.*$/, "").replace(/\./g, " ").replace(/\s+/g, " ").trim();
  const m = street.match(/^(\d+[A-Z]?(?:\s*(?:-|,|&)\s*\d+[A-Z]?)*)\s+(.*)$/);
  if (!m) return [];
  const words = m[2]
    .split(" ")
    .filter((w) => w && !DIRECTIONS.has(w) && !NOISE_WORDS.has(w))
    .map((w) => SUFFIXES[w] || w);
  // Drop trailing unit designators ("UNIT 2", "APT B") and the suffix.
  const unitAt = words.findIndex((w) => /^(UNIT|APT|STE|SUITE|BLDG)$/.test(w));
  const core = unitAt >= 0 ? words.slice(0, unitAt) : words;
  const suffixAt = core.findIndex((w, i) => i > 0 && Object.values(SUFFIXES).includes(w));
  const name = (suffixAt > 0 ? core.slice(0, suffixAt) : core).join(" ");
  return m[1].split(/\s*(?:-|,|&)\s*/).map((n) => `${n} ${name}`.trim());
}

export function addressKey(raw: string) {
  return addressKeys(raw)[0] || "";
}

function parseDate(text: string) {
  const m = String(text || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return 0;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return new Date(year, Number(m[1]) - 1, Number(m[2])).getTime();
}

function pickColumn(columns: string[], override: string, patterns: RegExp[]) {
  if (override) return override;
  for (const p of patterns) {
    const hit = columns.find((c) => p.test(c));
    if (hit) return hit;
  }
  return "";
}

function csvEscape(value: string) {
  const v = value ?? "";
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

// --- main -----------------------------------------------------------------

async function main() {
  log(`owner-leads starting (${args.discover ? "DISCOVER" : args.dryRun ? "dry run" : "run"})`);
  log(`diagnostics: ${diagDir}`);

  // Read the sheet first: a bad sheet id should fail before a 2FA prompt.
  const sheet = await getSheetValues(args.sheetId, `${args.tab}!A1:M2000`);
  const targets = sheet
    .map((row, i) => ({ rowNumber: i + 1, address: String(row[0] || "").trim(), existing: row.slice(8, 11) }))
    .slice(1)
    .filter((t) => t.address);
  log(`sheet: ${targets.length} addresses`);

  const managed = await launchConfiguredPersistentContext({
    backend: "local",
    persistentDir: resolve(repoRoot, ".playwright/flexmls-prospecting-profile"),
    headless: args.headless,
    viewport: { width: 1440, height: 960 },
    label: "flexmls-prospecting",
  });
  const context: BrowserContext = managed.context;

  try {
    const page = context.pages()[0] || (await context.newPage());
    const active = await loginIfNeeded(page);
    const { surface, strategy } = await openSavedSearch(active, args.searchName);
    const expected = await readExpectedCount(surface);
    log(`saved search "${args.searchName}" opened via ${strategy}; reports ${expected || "?"} matches`);

    const columns = await readColumnNames(surface);
    const dateCol = pickColumn(columns, args.dateCol, [/close.*d(ate|t)/i, /sold.*d(ate|t)/i, /sell.*d(ate|t)/i, /clo.*dt/i]);
    const priceCol = pickColumn(columns, args.priceCol, [/close.*pr/i, /sold.*pr/i, /sell.*pr/i, /^price$/i]);
    // On a Closed row FlexMLS's "price" column shows the sold price (verified:
    // list $/sqft × sqft × sold/list ratio = price on the discovery rows).
    const buyerCol = pickColumn(columns, args.buyerCol, [/^sm_/i, /sell.*(me|mem|agent)/i, /co_?sm/i, /buyer/i]);
    const officeCol = buyerCol.replace(/agent/i, "agency");

    if (args.discover) {
      const rows = await extractGenericRows(surface);
      await dumpSurface(surface, "results-grid-first-page");
      console.log("\n=== DISCOVERY ===");
      console.log(`matches reported: ${expected || "?"}; rows on first page: ${rows.length}`);
      console.log(`columns: ${JSON.stringify(columns)}`);
      console.log(`guessed → close date: ${dateCol || "NOT FOUND"} | sold price: ${priceCol || "NOT FOUND"} | buyer's agent: ${buyerCol || "NOT FOUND"}`);
      console.log("\nfirst 3 rows:");
      for (const r of rows.slice(0, 3)) console.log(JSON.stringify(r, null, 1));
      console.log(`\ndump: ${diagDir}\nNothing was written.`);
      return;
    }

    if (!dateCol || !priceCol || !buyerCol) {
      throw new Error(
        `Could not identify columns (date=${dateCol || "?"}, price=${priceCol || "?"}, buyer=${buyerCol || "?"}). ` +
          `Columns: ${columns.join(", ")}. Pass --date-col / --price-col / --buyer-col.`,
      );
    }

    // The virtualized grid is harvested 25 rows at a time; a short harvest
    // would silently report real sales as "no MLS sale found", so refuse it.
    if (expected > 10000) {
      throw new Error(
        `"${args.searchName}" returns ${expected} closings — narrow the saved search (e.g. Area = 01 - Old Town) and re-run.`,
      );
    }
    const rows = await harvestVirtualGrid(surface, expected);
    if (expected > 0 && rows.length < expected) {
      throw new Error(`Only ${rows.length} of ${expected} rows read; matches would be incomplete. Dump: ${diagDir}`);
    }
    log(`grid: ${rows.length} rows read`);

    // Every row on the target streets, for checking near-misses by hand.
    const streets = new Set(Array.from(new Set(targets.map((t) => addressKey(t.address).split(" ").slice(1).join(" ")))));
    const onStreets = rows.filter((r) => streets.has(addressKey(r.address).split(" ").slice(1).join(" ")) || /norfolk|sampson/i.test(r.address));
    await mkdir(diagDir, { recursive: true });
    await writeFile(resolve(diagDir, "street-rows.json"), JSON.stringify(onStreets.map((r) => ({ mls: r.mlsNumber, address: r.address, key: addressKey(r.address), date: r.cells[dateCol], price: r.cells[priceCol], type: r.cells.type })), null, 1));

    // Most recent closing per address key.
    const wanted = new Set(targets.map((t) => addressKey(t.address)));
    const best = new Map<string, GenericGridRow>();
    for (const r of rows) {
      for (const key of addressKeys(r.address)) {
        if (!wanted.has(key)) continue;
        const prev = best.get(key);
        if (!prev || parseDate(r.cells[dateCol]) > parseDate(prev.cells[dateCol])) best.set(key, r);
      }
    }
    log(`matched ${best.size} of ${wanted.size} addresses to a closed MLS record`);

    // Business cards, one per distinct buyer's agent.
    const cardCache = new Map<string, { email: string; phone: string }>();
    const results: Array<{ rowNumber: number; address: string; date: string; price: string; buyer: string; mls: string; skipped: boolean }> = [];
    for (const t of targets) {
      const r = best.get(addressKey(t.address));
      const hasExisting = t.existing.some((v) => String(v || "").trim());
      if (!r) {
        results.push({ rowNumber: t.rowNumber, address: t.address, date: "no MLS sale found", price: "", buyer: "", mls: "", skipped: hasExisting && !args.overwrite });
        continue;
      }
      const memberLinks = r.links[buyerCol] || [];
      const agent = memberLinks[0];
      const officeText = (officeCol !== buyerCol && (r.links[officeCol]?.[0]?.text || r.cells[officeCol])) || memberLinks[1]?.text || "";
      const office = officeText.replace(/\s*\([^)]*\)\s*$/, "");
      let contact = { email: "", phone: "" };
      if (agent?.memberId && !args.noCards) {
        contact = cardCache.get(agent.memberId) || (await resolveBusinessCard(surface, agent.memberId, agent.listingTechId));
        if (!contact.email && !cardCache.has(agent.memberId)) {
          await new Promise((r) => setTimeout(r, 1500));
          const retry = await resolveBusinessCard(surface, agent.memberId, agent.listingTechId);
          if (retry.email || retry.phone) contact = retry;
        }
        cardCache.set(agent.memberId, contact);
      }
      const agentName = agent?.text || r.cells[buyerCol] || "";
      const buyer = [agentName + (office ? ` (${office})` : ""), contact.email, contact.phone].filter(Boolean).join(" · ");
      results.push({
        rowNumber: t.rowNumber,
        address: t.address,
        date: r.cells[dateCol] || "",
        // A bare "$" is a closing whose price the listing agent didn't disclose.
        price: /\d/.test(r.cells[priceCol] || "") ? r.cells[priceCol] : "not disclosed in MLS",
        buyer,
        mls: r.mlsNumber,
        skipped: hasExisting && !args.overwrite,
      });
    }

    // CSV copy for the audit trail.
    await mkdir(resolve(repoRoot, "data/prospecting"), { recursive: true });
    const csvPath = resolve(repoRoot, `data/prospecting/owner-leads-${runStamp.slice(0, 10)}.csv`);
    const header = ["row", "address", "sale_date", "sold_amount", "buying_agent", "mls_number"];
    const lines = [header.join(",")].concat(
      results.map((r) => [String(r.rowNumber), r.address, r.date, r.price, r.buyer, r.mls].map(csvEscape).join(",")),
    );
    await writeFile(csvPath, `${lines.join("\n")}\n`);

    console.log("");
    for (const r of results) {
      console.log(`  row ${String(r.rowNumber).padStart(3)}  ${r.address.padEnd(18)} ${r.date.padEnd(18)} ${r.price.padEnd(12)} ${r.buyer}${r.skipped ? "  [kept existing]" : ""}`);
    }
    console.log(`\n  CSV: ${csvPath}`);

    if (args.dryRun) {
      console.log("  dry run — sheet not written.");
      return;
    }
    const data = results
      .filter((r) => !r.skipped)
      .map((r) => ({ range: `${args.tab}!I${r.rowNumber}:K${r.rowNumber}`, values: [[r.date, r.price, r.buyer]] }));
    data.push(...results.filter((r) => !r.skipped).map((r) => ({ range: `${args.tab}!M${r.rowNumber}`, values: [[r.mls]] })));
    data.push({ range: `${args.tab}!M1`, values: [["Sale MLS #"]] });
    await batchUpdateSheetValues(args.sheetId, data);
    console.log(`  wrote ${results.filter((r) => !r.skipped).length} rows to the sheet.`);
  } finally {
    await managed.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`\nowner-leads failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
