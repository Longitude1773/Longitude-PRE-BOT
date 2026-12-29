import { test } from "node:test";
import assert from "node:assert/strict";

import type { RawGridRow } from "./flexmls-session.ts";
import {
  CLOSED_COLUMNS,
  PENDING_COLUMNS,
  buildSummary,
  buyerAgentKey,
  cleanOffice,
  dealId,
  dealTypeFrom,
  decideClosing,
  isDualAgency,
  isPlaceholderAgent,
  nightlyRentalColumn,
  normalizeAddress,
  normalizeStatus,
  parseDealRow,
  parseUsDate,
  pickEvalRow,
  planRun,
  taskBody,
  taskSubject,
  templateFor,
  toCsv,
  withinLookback,
  type DealRecord,
  type DealRow,
} from "./deal-watcher-lib.ts";

// ------------------------------------------------------------ fixtures ----

function link(name: string, memberId = "", listingTechId = "L1") {
  return {
    text: name,
    onclick: memberId ? `selectL('${listingTechId}', true); showBusinessCard('${memberId}', event);` : "",
  };
}

function rawRow(over: Partial<{ mls: string; status: string; price: string; date: string; buyers: Array<[string, string]>; lister: [string, string] }> = {}): RawGridRow {
  const buyers = over.buyers ?? [["Katy Mullin Patterson", "M-KATY"]];
  const lister = over.lister ?? ["Bettina Lally", "M-BETT"];
  return {
    rowId: `row-${over.mls ?? "12400935"}`,
    mlsNumber: over.mls ?? "12400935",
    cells: {
      status: over.status ?? "Pending",
      address: "1364 W Stillwater Drive R1092",
      userdefined2: "24-Mayflower-Jord'll",
      subdivision: "The Mason",
      type: "C",
      book_sec: "SM",
      status_change_date: over.date ?? "12/27/2026",
      price: over.price ?? "$1,250,000",
      sell_agency_id: "BHHS Utah Properties - SV (BHU2)",
    },
    links: {
      me_tech_id: [link(lister[0], lister[1]), link("BHHS Utah Properties - SV (BHU2)", "M-OFFICE")],
      sell_agent_id: buyers.map(([n, id]) => link(n, id)),
      sell_agency_id: [link("BHHS Utah Properties - SV (BHU2)", "M-OFFICE")],
    },
  };
}

function deal(over: Partial<DealRecord> = {}): DealRecord {
  return {
    deal_id: "12400935:m:M-KATY",
    mls_number: "12400935",
    buyer_agent_key: "m:M-KATY",
    buyer_agent_name: "Katy Mullin Patterson",
    buyer_agent_member_id: "M-KATY",
    buyer_agent_email: "katy@mullinrealestate.com",
    buyer_agent_phone: "435-901-9250",
    buyer_office: "BHHS Utah Properties - SV",
    co_buyer_agent_name: null,
    co_buyer_agent_email: null,
    listing_agent_name: "Bettina Lally",
    listing_agent_member_id: "M-BETT",
    listing_brokerage: "BHHS Utah Properties - SV",
    dual_agency: false,
    address: "1364 W Stillwater Drive R1092",
    city: "Park City",
    area: "24-Mayflower-Jord'll",
    subdivision: null,
    property_type: "C/SM",
    list_price: 1_250_000,
    nightly_rental_raw: "Yes",
    nightly_rental_source: "supabase",
    deal_type: "str",
    status: "pending",
    exit_reason: null,
    pending_date: "2026-12-27",
    closed_date: null,
    first_seen_at: "2026-12-28T12:30:00.000Z",
    last_seen_at: "2026-12-28T12:30:00.000Z",
    exited_at: null,
    evaluation_id: null,
    evaluation_status: null,
    pre_url: null,
    eval_match: null,
    hubspot_contact_id: null,
    pending_task_id: null,
    pending_task_template: "Pending-STR",
    pending_task_created_at: null,
    pending_task_cancelled_at: null,
    closing_task_id: null,
    closing_task_template: null,
    closing_task_created_at: null,
    reply_checked_at: null,
    reply_check_result: null,
    last_replied_at: null,
    min_list_price_at_entry: 1_000_000,
    mode: "dry_run",
    ...over,
  };
}

const pending = (over: Parameters<typeof rawRow>[0] = {}) => parseDealRow(rawRow(over), "pending");
const closedRow = (over: Parameters<typeof rawRow>[0] = {}) =>
  parseDealRow(rawRow({ status: "Closed", ...over }), "closed");

function plan(over: Partial<Parameters<typeof planRun>[0]> = {}) {
  return planRun({
    today: "2026-12-28",
    pendingRows: [],
    pendingComplete: true,
    closedRows: [],
    closedComplete: true,
    deals: [],
    minListPrice: 1_000_000,
    lookbackDays: 7,
    lastRunDate: "2026-12-27",
    ...over,
  });
}

// ------------------------------------------------------ sold price guard ----

test("the Closed grid allowlist never includes a price column", () => {
  for (const col of CLOSED_COLUMNS) assert.doesNotMatch(col, /price|sold_price|^mls$|userdefined55|userdefined30/);
  assert.ok(PENDING_COLUMNS.includes("price"), "Pending rows read the list price");
});

test("a Closed row never yields a price, even if one is present in the cells", () => {
  const row = parseDealRow(rawRow({ status: "Closed", price: "$999,999" }), "closed");
  assert.equal(row.listPrice, null);
});

test("no sold-price field exists on a DealRecord, and the task body shows list price only", () => {
  const keys = Object.keys(deal());
  assert.equal(keys.some((k) => /sold|sale_price|close_price/.test(k)), false);
  const body = taskBody("Closed-STR follow-up", deal({ closed_date: "2027-01-15" }));
  assert.match(body, /List price: \$1,250,000/);
  assert.doesNotMatch(body, /sold/i);
});

// ----------------------------------------------------------------- parsing ----

test("parseDealRow reads the buyer's agent, co-agent, office and list price", () => {
  const row = pending({ buyers: [["Zachary J Fisher", "M-ZACH"], ["Ben Fisher", "M-BEN"]] });
  assert.equal(row.status, "pending");
  assert.equal(row.listPrice, 1_250_000);
  assert.equal(row.statusChangeDate, "2026-12-27");
  assert.deepEqual(row.buyerAgents.map((a) => [a.name, a.memberId]), [["Zachary J Fisher", "M-ZACH"], ["Ben Fisher", "M-BEN"]]);
  assert.equal(row.buyerOffice, "BHHS Utah Properties - SV");
  assert.equal(row.listingAgent?.memberId, "M-BETT");
});

test("status variants normalize", () => {
  assert.equal(normalizeStatus("Pending - Status Change"), "pending");
  assert.equal(normalizeStatus("Closed - Status Change"), "closed");
  assert.equal(normalizeStatus("Active"), "other");
});

test("small parsers", () => {
  assert.equal(parseUsDate("3/8/2024"), "2024-03-08");
  assert.equal(parseUsDate(""), "");
  assert.equal(cleanOffice("RE/MAX Associates (Layton) (METRO)"), "RE/MAX Associates");
  assert.equal(nightlyRentalColumn({ status: "Status", userdefined77: "Nightly Rental Allowed" }), "userdefined77");
  assert.equal(nightlyRentalColumn({ status: "Status" }), "");
  // The live template has both; order must not matter.
  const minDays = "Minimum Number of Days for Nightly Rental";
  assert.equal(nightlyRentalColumn({ geo_county: minDays, userdefined53: "Nightly Rental Allowed" }), "userdefined53");
  assert.equal(nightlyRentalColumn({ userdefined53: "Nightly Rental Allowed", geo_county: minDays }), "userdefined53");
  assert.equal(nightlyRentalColumn({ geo_county: minDays }), "");
  assert.equal(nightlyRentalColumn({ userdefined9: "Nightly Rentals OK" }), "userdefined9");
});

// ---------------------------------------------------------------- identity ----

test("deal identity prefers the member id, falls back to name + office", () => {
  assert.equal(buyerAgentKey({ name: "Cole Klekas", memberId: "M1", listingTechId: "" }, "x"), "m:M1");
  assert.equal(buyerAgentKey({ name: "Cole  Klekas", memberId: "", listingTechId: "" }, "Engel & Volkers"), "n:cole klekas|engel volkers");
  assert.equal(buyerAgentKey(null, "x"), "");
  assert.equal(dealId("123", "m:M1"), "123:m:M1");
});

test("dual agency: buyer's agent is the listing agent", () => {
  assert.equal(isDualAgency(pending({ buyers: [["Bettina Lally", "M-BETT"]] })), true);
  assert.equal(isDualAgency(pending()), false);
});

test("nightly rental: Yes is STR; No and blank are second home", () => {
  assert.equal(dealTypeFrom("Yes"), "str");
  assert.equal(dealTypeFrom("No"), "second_home");
  assert.equal(dealTypeFrom(""), "second_home");
});

test("normalizeAddress matches grid and Supabase forms", () => {
  assert.equal(normalizeAddress("1364 W Stillwater Drive #R1092, Park City, UT 84060"), normalizeAddress("1364 W Stillwater Dr R1092"));
  assert.equal(normalizeAddress("3703 Blackstone Drive Unit 106"), "3703 blackstone dr 106");
});

test("lookback window is inclusive of today and 7 days back", () => {
  assert.equal(withinLookback("2026-12-21", "2026-12-28", 7), true);
  assert.equal(withinLookback("2026-12-20", "2026-12-28", 7), false);
  assert.equal(withinLookback("", "2026-12-28", 7), false);
});

test("Non Member Licensee is a placeholder, not a contact", () => {
  assert.equal(isPlaceholderAgent("Non Member Licensee"), true);
  assert.equal(isPlaceholderAgent("Somebody", "non@non-member.com"), true);
  assert.equal(isPlaceholderAgent("Julie Snyder", "julie@inhabitparkcity.com"), false);
});

test("a second home with no nightly-rental data says so in the task body", () => {
  const body = taskBody("Pending-Second Home", deal({ deal_type: "second_home", nightly_rental_raw: null, nightly_rental_source: "none (blank → second home)" }));
  assert.match(body, /nightly rental NOT on file/);
  const known = taskBody("Pending-Second Home", deal({ deal_type: "second_home", nightly_rental_raw: "No", nightly_rental_source: "supabase" }));
  assert.match(known, /Type: Second home$/m);
});

// --------------------------------------------------------------- templates ----

test("four templates, named in subject and body", () => {
  assert.equal(templateFor("pending", "str"), "Pending-STR");
  assert.equal(templateFor("pending", "second_home"), "Pending-Second Home");
  assert.equal(templateFor("closed", "str"), "Closed-STR follow-up");
  assert.equal(templateFor("closed", "second_home"), "Closed-Second Home follow-up");
  assert.equal(taskSubject("Pending-STR", deal()), "Pending-STR — 1364 W Stillwater Drive R1092 · MLS 12400935");
  assert.match(taskBody("Pending-STR", deal()), /^Use HubSpot template: Pending-STR/);
});

test("task body carries co-agent, dual agency and evaluation notes", () => {
  const body = taskBody(
    "Pending-STR",
    deal({ co_buyer_agent_name: "Ben Fisher", co_buyer_agent_email: "ben@x.com", dual_agency: true, pre_url: "https://pre/properties/x" }),
  );
  assert.match(body, /Co-buyer agent: Ben Fisher \(ben@x\.com\)/);
  assert.match(body, /Dual agency: the buyer's agent is also the listing agent\./);
  assert.match(body, /Evaluation: https:\/\/pre\/properties\/x/);
  assert.match(taskBody("Pending-STR", deal({ evaluation_status: "posted" })), /exists \(posted\), not approved — no link/);
  assert.doesNotMatch(taskBody("Pending-Second Home", deal({ deal_type: "second_home" })), /Evaluation:/);
});

// -------------------------------------------------------------- reply rule ----

test("closing: reply after the pending task → log only (even with the task open)", () => {
  const d = decideClosing({ hasEmail: true, lastRepliedAt: "2027-01-02T00:00:00Z", pendingTaskCreatedAt: "2026-12-28T00:00:00Z", pendingTaskOpen: true });
  assert.equal(d.action, "log_reply");
});

test("closing: a reply from BEFORE the pending task doesn't count", () => {
  const d = decideClosing({ hasEmail: true, lastRepliedAt: "2026-12-01T00:00:00Z", pendingTaskCreatedAt: "2026-12-28T00:00:00Z", pendingTaskOpen: false });
  assert.equal(d.action, "create_closing_task");
});

test("closing: no reply + task open → switch it; no email → nothing", () => {
  assert.equal(decideClosing({ hasEmail: true, lastRepliedAt: null, pendingTaskCreatedAt: "2026-12-28T00:00:00Z", pendingTaskOpen: true }).action, "update_pending_task");
  assert.equal(decideClosing({ hasEmail: false, lastRepliedAt: null, pendingTaskCreatedAt: null, pendingTaskOpen: true }).action, "no_email");
});

// ---------------------------------------------------------------- planning ----

test("new pending inside the lookback at/above the minimum enters", () => {
  const r = plan({ pendingRows: [pending()] });
  assert.equal(r.newPendings.length, 1);
  assert.equal(r.filteredOut.length, 0);
});

test("the minimum filters on LIST price, at entry only", () => {
  const r = plan({ pendingRows: [pending({ price: "$999,000" })] });
  assert.equal(r.newPendings.length, 0);
  assert.equal(r.filteredOut.length, 1);
  // Already tracked → still followed through to closing even if the minimum rises.
  const tracked = plan({ closedRows: [closedRow()], deals: [deal({ list_price: 1_100_000 })], minListPrice: 2_000_000 });
  assert.equal(tracked.closings.length, 1);
});

test("old pendings (outside the lookback) never enter", () => {
  const r = plan({ pendingRows: [pending({ date: "03/18/2024" })] });
  assert.equal(r.newPendings.length + r.filteredOut.length, 0);
});

test("reruns are safe: a tracked deal is refreshed, not re-added", () => {
  const r = plan({ pendingRows: [pending()], deals: [deal()] });
  assert.equal(r.newPendings.length, 0);
  assert.equal(r.stillPending.length, 1);
});

test("a new buyer's agent on a tracked MLS is a new deal, and the old deal exits", () => {
  const r = plan({ pendingRows: [pending({ date: "03/18/2024", buyers: [["Cole Klekas", "M-COLE"]] })], deals: [deal()] });
  assert.equal(r.newPendings.length, 1);
  assert.equal(r.newPendings[0].buyerAgents[0].name, "Cole Klekas");
  assert.deepEqual(r.exits.map((d) => d.deal_id), ["12400935:m:M-KATY"]);
});

test("a tracked deal missing from both grids has exited", () => {
  const r = plan({ deals: [deal()] });
  assert.equal(r.exits.length, 1);
});

test("exits are NOT inferred when a grid was incomplete or the last run is stale", () => {
  assert.equal(plan({ deals: [deal()], pendingComplete: false }).exits.length, 0);
  const stale = plan({ deals: [deal()], lastRunDate: "2026-12-20" });
  assert.equal(stale.exits.length, 0);
  assert.match(stale.exitsSkippedReason, /more than 6 days/);
});

test("a blank buyer's agent on the row doesn't exit the tracked deal", () => {
  const r = plan({ pendingRows: [pending({ buyers: [] })], deals: [deal()] });
  assert.equal(r.exits.length, 0);
});

test("an exited deal pending again with the same agent is reopened", () => {
  const r = plan({ pendingRows: [pending()], deals: [deal({ status: "exited" })] });
  assert.equal(r.reopened.length, 1);
});

test("closings match tracked deals; others are untracked; closed deals aren't re-closed", () => {
  const r = plan({ closedRows: [closedRow(), closedRow({ mls: "99999999" })], deals: [deal()] });
  assert.equal(r.closings.length, 1);
  assert.equal(r.closings[0].agentChanged, false);
  assert.deepEqual(r.untrackedClosings.map((x) => x.mlsNumber), ["99999999"]);
  assert.equal(plan({ closedRows: [closedRow()], deals: [deal({ status: "closed" })] }).untrackedClosings.length, 0);
});

test("a closing whose buyer's agent changed still closes the tracked deal, flagged", () => {
  const r = plan({ closedRows: [closedRow({ buyers: [["Cole Klekas", "M-COLE"]] })], deals: [deal()] });
  assert.equal(r.closings.length, 1);
  assert.equal(r.closings[0].agentChanged, true);
});

// ----------------------------------------------------------- evals / output ----

test("pickEvalRow: approved wins over a newer version, else newest", () => {
  const rows = [
    { "Eval ID": "a", Version: 2, Status: "approved" },
    { "Eval ID": "b", Version: 3, Status: "posted" },
  ];
  assert.equal(pickEvalRow(rows)?.["Eval ID"], "a");
  assert.equal(pickEvalRow([{ "Eval ID": "c", Version: 1, Status: "posted" }, { "Eval ID": "d", Version: 4, Status: "posted" }])?.["Eval ID"], "d");
  assert.equal(pickEvalRow([]), null);
});

test("CSV escapes commas, quotes and newlines", () => {
  const out = toCsv([{ address: 'a, "b"', would_body: "x\ny" }]);
  assert.match(out, /"a, ""b"""/);
  assert.match(out, /"x\ny"/);
});

test("summary says DRY RUN and caps long lists", () => {
  const text = buildSummary({
    today: "2026-12-29",
    dryRunDay: 1,
    dryRunUntil: "2027-01-04",
    minListPrice: 1_000_000,
    grids: { pending: { collected: 493, expected: 493 }, closed: { collected: 17, expected: 17 } },
    wouldCreate: Array.from({ length: 40 }, (_, i) => `task ${i}`),
    closings: [],
    exits: [],
    missingEmail: ["x"],
    noBuyerAgent: [],
    filteredOutCount: 5,
    untrackedClosings: [],
    warnings: [],
    csvPath: "data/deals/2026-12-29.csv",
    newCounts: { str: 1, secondHome: 2 },
  });
  assert.match(text, /DRY RUN/);
  assert.match(text, /Filtered out \(list < \$1,000,000\): \*5\*/);
  assert.match(text, /…and 10 more/);
  assert.match(text, /No buyer's-agent email/);
});

// Silence an unused-import lint in editors.
void (null as unknown as DealRow);
