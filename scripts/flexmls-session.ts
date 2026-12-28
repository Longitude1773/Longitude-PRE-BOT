/**
 * FlexMLS session + saved-search helpers for scheduled jobs that run on their
 * OWN browser profile (not the always-on watcher's).
 *
 * Adapted from scripts/stalled-outreach.ts (the proven sign-in state machine,
 * saved-search opener and business-card reader). watch-mls.ts exports nothing,
 * so it is not a source. stalled-outreach.ts still carries its own copies —
 * moving it onto this module is a follow-up (see HANDOFF).
 *
 * New here: `collectGridRows`. The FlexMLS results grid is VIRTUALIZED — it
 * keeps a window of ~100 rows in the DOM, and scrolling `#gridC` fetches the
 * next 25 (`getListings`) while dropping rows off the top (see `scrollCall` in
 * the page's searchresults-*.js: `begindex` / `endindex` slide forward). So
 * the DOM row count never reaches the match total, and "scroll until the row
 * count stops growing" stalls at 100 — the bug the 2026-12-28 discovery run
 * hit (100 of 493). The collector instead scrolls the grid container step by
 * step and accumulates rows keyed by listing as they pass through, checking
 * the page's own `endindex` / `current_grid_totallistings` counters.
 *
 * Usage: call configureFlexSession() once, after .env is loaded.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Frame, Page } from "playwright";

export type FlexSurface = Page | Frame;

export class TwoFactorRequiredError extends Error {
  constructor(public readonly phoneSuffix: string) {
    super(`FlexMLS is asking for a security code${phoneSuffix ? ` (texted to the number ending ${phoneSuffix})` : ""}.`);
    this.name = "TwoFactorRequiredError";
  }
}

type SessionConfig = {
  log: (message: string) => void;
  /** Where diagnostic HTML dumps go. */
  diagDir: string;
  /** "wait" = sit on the code screen for a human (headed runs); "fail" = throw TwoFactorRequiredError. */
  twoFactor: "wait" | "fail";
  loginTimeoutMinutes: number;
};

let config: SessionConfig = {
  log: (message) => console.log(message),
  diagDir: resolve(import.meta.dirname, "..", "data/inbox/flexmls-session"),
  twoFactor: "fail",
  loginTimeoutMinutes: 15,
};

export function configureFlexSession(next: Partial<SessionConfig>) {
  config = { ...config, ...next };
}

function env() {
  return {
    baseUrl: process.env.FLEXMLS_URL,
    username: process.env.FLEXMLS_USERNAME,
    password: process.env.FLEXMLS_PASSWORD,
    openIdUrl: process.env.FLEXMLS_OPENID_URL || "https://pc.flexmls.com/openid_rp?provider_id=44",
    dashboardUrl:
      process.env.FLEXMLS_DASHBOARD_URL ||
      "https://pc.flexmls.com/cgi-bin/mainmenu.cgi?cmd=srv+flexdash/private_dashboard.html&command_line_mode=true&no_html_header=true",
    searchStepUrl: process.env.FLEXMLS_SEARCH_URL || "https://pc.flexmls.com/cgi-bin/mainmenu.cgi?cmd=url+search/list/step1.html",
  };
}

// --- diagnostics ------------------------------------------------------------

export async function dumpSurface(surface: FlexSurface, label: string) {
  const html = await surface.content().catch(() => "");
  if (!html) return "";
  await mkdir(config.diagDir, { recursive: true });
  const path = resolve(config.diagDir, `${label}.html`);
  await writeFile(path, html);
  return path;
}

// --- surface helpers ----------------------------------------------------------

async function surfaceBodyText(surface: FlexSurface) {
  return await surface.locator("body").innerText().catch(() => "");
}

function surfaceUrl(surface: FlexSurface) {
  return "url" in surface ? surface.url() : "";
}

export async function findFlexSurface(page: Page): Promise<FlexSurface> {
  const markers = ["QuickLaunch", "Results:", "Change Search Template", "MLS # Search", "Saved Searches", "Hot Sheet For"];
  const topLevelBody = await surfaceBodyText(page);
  if (markers.some((m) => topLevelBody.includes(m))) return page;

  for (const frame of page.frames()) {
    const body = await surfaceBodyText(frame);
    const url = frame.url();
    if (markers.some((m) => body.includes(m)) || url.includes("mainmenu") || url.includes("search/")) {
      return frame;
    }
  }
  return page;
}

async function isPortalHome(page: Page) {
  const url = page.url();
  const body = await page.locator("body").innerText().catch(() => "");
  return url.includes("portal.parkcityrealtors.com/home") || (body.includes("Resources & Services") && body.includes("FLEXMLS"));
}

async function showsSignInForm(page: Page) {
  const body = await page.locator("body").innerText().catch(() => "");
  if (/sign in to your account|reset password/i.test(body)) return true;
  return await page.locator('input[type="password"]').first().isVisible().catch(() => false);
}

/**
 * The sign-in page is served from pc.flexmls.com too, so a hostname match is
 * NOT evidence of a session (the 2026-09-10 looksLoggedIn bug). A visible
 * sign-in form is authoritative "no".
 */
export async function looksLoggedIn(page: Page) {
  if (await showsSignInForm(page)) return false;
  const surface = await findFlexSurface(page);
  const url = surfaceUrl(surface);
  const body = await surfaceBodyText(surface);
  if (["QuickLaunch", "MLS # Search", "Change Search Template", "Saved Searches", "Results:"].some((m) => body.includes(m))) {
    return true;
  }
  return url.includes("mainmenu") || url.includes("search/") || url.includes("private_dashboard");
}

async function enterFlexmlsFromPortal(page: Page): Promise<Page> {
  if (!(await isPortalHome(page))) return page;
  const restore = page.locator('button:has-text("Restore")').first();
  if (await restore.isVisible().catch(() => false)) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(500);
  }
  for (const selector of [
    'a[href*="pc.flexmls.com/openid_rp"]',
    'a[href*="flexmls.com/openid_rp"]',
    'a[href*="pc.flexmls.com"]',
    'a[href*="flexmls.com"]',
    "text=FLEXMLS",
  ]) {
    const link = page.locator(selector).first();
    if (!(await link.isVisible().catch(() => false))) continue;
    const popup = page.waitForEvent("popup", { timeout: 5000 }).catch(() => null);
    await link.click().catch(() => {});
    const maybePopup = await popup;
    if (maybePopup) {
      await maybePopup.waitForLoadState("domcontentloaded").catch(() => {});
      await maybePopup.waitForTimeout(1500);
      await maybePopup.bringToFront().catch(() => {});
      return maybePopup;
    }
    await page.waitForTimeout(2500);
    if (page.url().includes("flexmls.com") || (await looksLoggedIn(page))) return page;
  }
  return page;
}

async function submitCredentials(page: Page): Promise<boolean> {
  const passwordInput = page.locator('input[type="password"]').first();
  if (!(await passwordInput.isVisible().catch(() => false))) return false;
  const { username, password } = env();
  if (!username || !password) throw new Error("FLEXMLS_USERNAME / FLEXMLS_PASSWORD are not set.");

  const usernameInput = page.locator('input[type="text"], input[name*="user" i], input[id*="user" i]').first();
  config.log("submitting credentials");
  await usernameInput.fill(username).catch(() => {});
  await passwordInput.fill(password).catch(() => {});
  await page
    .locator('button:has-text("Login"), button:has-text("Sign in"), input[type="submit"], button[type="submit"]')
    .first()
    .click()
    .catch(() => {});
  await page.waitForTimeout(4000);
  return true;
}

/**
 * On the security-code screen: tick "Trust this device" so the profile only
 * ever needs one code, then either wait for a human (headed) or throw.
 *
 * Never asks for the code in Slack: the always-on watcher reads 2FA codes
 * posted in its channel and would consume a code meant for this job.
 */
async function handleTwoFactor(page: Page): Promise<void> {
  const body = await page.locator("body").innerText().catch(() => "");
  if (/trust this device/i.test(body)) {
    const trustBox = page.locator('input[type="checkbox"]').first();
    if (await trustBox.isVisible().catch(() => false)) {
      await trustBox.check().catch(() => {});
      config.log('checked "Trust this device" so future runs skip the code');
    }
  }
  const digits = body.match(/sent to \(?[#\d]{3}\)?[ -]?[#\d]{3}-?(\d{4})/)?.[1] || "";

  if (config.twoFactor === "fail") throw new TwoFactorRequiredError(digits);

  config.log("");
  config.log("  >>> FlexMLS is asking for a security code.");
  if (digits) config.log(`  >>> It was texted to the number ending ${digits}.`);
  config.log("  >>> Enter it in the Chrome window that just opened.");
  config.log(`  >>> Waiting up to ${config.loginTimeoutMinutes} minutes.`);
  config.log("");

  const deadline = Date.now() + config.loginTimeoutMinutes * 60 * 1000;
  while (Date.now() < deadline) {
    if (await looksLoggedIn(page)) return;
    if (await isPortalHome(page)) return;
    const now = await page.locator("body").innerText().catch(() => "");
    if (!/security code|verification code|trust this device/i.test(now)) return;
    await page.waitForTimeout(3000);
  }
}

/**
 * Drive the session to a signed-in FlexMLS surface from wherever it is.
 * Every branch ESCALATES rather than repeating (retrying the portal click was
 * a livelock once). Direct OpenID navigation first; portal click as fallback.
 */
export async function ensureSignedIn(page: Page): Promise<Page> {
  const { openIdUrl, dashboardUrl, baseUrl } = env();
  let active = page;
  const tries = new Map<string, number>();
  const used = (key: string, max = 2) => {
    const n = (tries.get(key) || 0) + 1;
    tries.set(key, n);
    return n > max;
  };

  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (await looksLoggedIn(active)) {
      if (attempt > 0) config.log("signed in to FlexMLS");
      return active;
    }
    const body = await active.locator("body").innerText().catch(() => "");

    if (/security code|verification code|trust this device/i.test(body)) {
      if (!used("2fa", 2)) {
        await handleTwoFactor(active);
        continue;
      }
    }
    if (!used("credentials", 2) && (await submitCredentials(active))) continue;

    if (!used("openid", 3)) {
      config.log("navigating to the FlexMLS OpenID entry point");
      await active.goto(openIdUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
      await active.waitForTimeout(3000);
      continue;
    }
    if ((await isPortalHome(active)) && !used("portal", 1)) {
      config.log("in the PCR portal, looking for a FlexMLS link");
      const next = await enterFlexmlsFromPortal(active);
      if (next !== active) active = next;
      await active.waitForTimeout(2500);
      continue;
    }
    if (!used("dashboard", 1)) {
      await active.goto(dashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
      await active.waitForTimeout(2500);
      continue;
    }
    if (!used("base", 1) && baseUrl) {
      await active.goto(baseUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
      await active.waitForTimeout(2500);
      continue;
    }
    break;
  }

  const dump = await dumpSurface(active, "sign-in-failed");
  throw new Error(`Could not reach a signed-in FlexMLS page (url: ${active.url()}). Dump: ${dump}`);
}

export async function loginIfNeeded(page: Page): Promise<Page> {
  const { baseUrl } = env();
  if (!baseUrl) throw new Error("FLEXMLS_URL is not set.");
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  return await ensureSignedIn(page);
}

// --- saved searches -------------------------------------------------------------

async function gotoDashboard(page: Page): Promise<Page> {
  const { dashboardUrl } = env();
  let active = await ensureSignedIn(page);
  await active.goto(dashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  await active.waitForTimeout(3000);
  active = await ensureSignedIn(active);
  if (!active.url().includes("private_dashboard")) {
    await active.goto(dashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    await active.waitForTimeout(2500);
  }
  return active;
}

async function hasResults(surface: FlexSurface) {
  return (await surface.locator("tr.listing").count().catch(() => 0)) > 0;
}

/**
 * Open a saved search from the dashboard gadget (exact link text first, then
 * looser matches, then the search screen). Returns the results surface.
 */
export async function openSavedSearch(page: Page, name: string): Promise<{ surface: FlexSurface; strategy: string }> {
  const { searchStepUrl } = env();
  const active = await gotoDashboard(page);
  let surface = await findFlexSurface(active);

  for (let i = 0; i < 10; i += 1) {
    const body = await surfaceBodyText(surface);
    if (body.includes(name) || body.includes("Saved Searches")) break;
    await active.waitForTimeout(1000);
    surface = await findFlexSurface(active);
  }

  const attempts: Array<{ strategy: string; run: () => Promise<void> }> = [
    { strategy: "gadget-exact-link", run: async () => surface.locator(`a:text-is("${name}")`).first().click({ timeout: 8000 }) },
    { strategy: "gadget-loose-link", run: async () => surface.locator(`a:has-text("${name}")`).first().click({ timeout: 8000 }) },
    { strategy: "gadget-any-clickable", run: async () => surface.locator(`text="${name}"`).first().click({ timeout: 8000 }) },
    {
      strategy: "search-screen",
      run: async () => {
        await active.goto(searchStepUrl, { waitUntil: "domcontentloaded" });
        await active.waitForTimeout(3000);
        const s = await findFlexSurface(active);
        await s.locator(`a:has-text("${name}"), option:has-text("${name}")`).first().click({ timeout: 8000 });
      },
    },
  ];

  for (const attempt of attempts) {
    try {
      await attempt.run();
      await active.waitForTimeout(4000);
      const next = await findFlexSurface(active);
      if (await hasResults(next)) {
        config.log(`opened saved search "${name}" via ${attempt.strategy}`);
        return { surface: next, strategy: attempt.strategy };
      }
    } catch {
      /* try the next strategy */
    }
    surface = await findFlexSurface(active);
  }

  const path = await dumpSurface(surface, `saved-search-not-opened-${name.replace(/\W+/g, "-")}`);
  throw new Error(
    `Could not open the saved search "${name}" (or it has no results). Dump: ${path}\n` +
      "Check the name matches exactly and that it shows in the dashboard's Saved Searches gadget.",
  );
}

/** The search's match total, from the results header. 0 when unreadable. */
export async function readExpectedCount(surface: FlexSurface): Promise<number> {
  const fromGlobal = await surface
    .evaluate(() => Number((window as unknown as { current_grid_totallistings?: number }).current_grid_totallistings || 0))
    .catch(() => 0);
  if (fromGlobal > 0) return fromGlobal;
  const text = await surface.locator("#matchesdiv").first().innerText().catch(() => "");
  const n = Number((text || "").replace(/[^\d]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Header column name → visible label, e.g. { sell_agent_id: "Selling Member" }. */
export async function readColumnLabels(surface: FlexSurface): Promise<Record<string, string>> {
  return await surface
    .evaluate(() => {
      const out: Record<string, string> = {};
      for (const el of Array.from(document.querySelectorAll("span.heading[data-column-name]"))) {
        const n = el.getAttribute("data-column-name") || "";
        if (n) out[n] = (el.textContent || "").replace(/\s+/g, " ").trim();
      }
      for (const el of Array.from(document.querySelectorAll('th[class*="column_"]'))) {
        const m = (el.className || "").match(/column_([a-z0-9_]+)/i);
        if (m && !out[m[1]]) out[m[1]] = (el.textContent || "").replace(/\s+/g, " ").trim();
      }
      return out;
    })
    .catch(() => ({}));
}

/**
 * One grid row, reduced to an ALLOWLIST of columns. Columns not in the list
 * are never read out of the page — this is how callers guarantee a column
 * (e.g. a closed row's Price, which is the sold price) never enters the bot.
 */
export type RawGridRow = {
  /** Listing record id from `tr#row-<id>` — the stable de-dupe key. */
  rowId: string;
  mlsNumber: string;
  cells: Record<string, string>;
  /** Per allowed column: its links' text + onclick (agent names carry showBusinessCard ids). */
  links: Record<string, Array<{ text: string; onclick: string }>>;
};

async function readVisibleRows(surface: FlexSurface, columns: string[]): Promise<RawGridRow[]> {
  return await surface.evaluate((allowed) => {
    // No named function expressions in here: tsx turns them into calls to
    // esbuild's __name helper, which does not exist in the page.
    const allow = new Set(allowed);
    const out = [];
    for (const row of Array.from(document.querySelectorAll("tr.listing")) as HTMLElement[]) {
      const rowId = (row.id || "").replace(/^row-/, "").replace(/_dummy$/, "");
      if (!rowId || (row.id || "").endsWith("_dummy")) continue;
      const cells: Record<string, string> = {};
      const links: Record<string, Array<{ text: string; onclick: string }>> = {};
      for (const td of Array.from(row.querySelectorAll('td[class*="column_"]'))) {
        const m = (td.className || "").match(/column_([a-z0-9_]+)/i);
        if (!m || !allow.has(m[1])) continue;
        cells[m[1]] = (td.textContent || "").replace(/\s+/g, " ").trim();
        links[m[1]] = Array.from(td.querySelectorAll("a"))
          .map((a) => ({ text: (a.textContent || "").replace(/\s+/g, " ").trim(), onclick: a.getAttribute("onclick") || "" }))
          .filter((l) => l.text);
      }
      const actionEl = row.querySelector(".triangle_down_icon_span");
      const mlsNumber = (actionEl?.getAttribute("list_nbr") || "").replace(/\s+/g, "").trim();
      out.push({ rowId, mlsNumber, cells, links });
    }
    return out;
  }, columns);
}

type GridCounters = { endindex: number; total: number; running: boolean; loading: boolean; scrollable: boolean };

async function readCounters(surface: FlexSurface): Promise<GridCounters> {
  return await surface
    .evaluate(() => {
      const w = window as unknown as { endindex?: number; current_grid_totallistings?: number; alreadyrunning?: boolean };
      const ids = ["morelistingstop", "morelistingsbot", "loadingdiv"];
      const loading = ids.some((id) => {
        const el = document.getElementById(id);
        return Boolean(el && el.style.display !== "none");
      });
      const grid = document.getElementById("gridC");
      return {
        endindex: Number(w.endindex || 0),
        total: Number(w.current_grid_totallistings || 0),
        running: Boolean(w.alreadyrunning),
        loading,
        scrollable: Boolean(grid && grid.scrollHeight > grid.clientHeight),
      };
    })
    .catch(() => ({ endindex: 0, total: 0, running: false, loading: false, scrollable: false }));
}

export type CollectResult = {
  rows: RawGridRow[];
  expected: number;
  /** True only when every listing the search reports was collected. */
  complete: boolean;
  passes: number;
};

/**
 * Walk the virtualized grid top to bottom, accumulating rows by listing id.
 * `onNewRow` runs while the row is still in the DOM (business-card lookups
 * call page functions that expect the row to be present).
 */
export async function collectGridRows(
  surface: FlexSurface,
  columns: string[],
  onNewRow?: (row: RawGridRow) => Promise<void>,
): Promise<CollectResult> {
  const pause = (ms: number) => ("waitForTimeout" in surface ? surface.waitForTimeout(ms) : new Promise((r) => setTimeout(r, ms)));
  const expected = await readExpectedCount(surface);
  const seen = new Map<string, RawGridRow>();

  const absorb = async () => {
    for (const row of await readVisibleRows(surface, columns)) {
      if (seen.has(row.rowId)) continue;
      seen.set(row.rowId, row);
      if (onNewRow) await onNewRow(row);
    }
  };

  // Start from the top so nothing above the initial window is skipped.
  await surface.evaluate(() => {
    const grid = document.getElementById("gridC");
    if (grid) grid.scrollTop = 0;
  }).catch(() => {});
  await pause(1000);
  await absorb();

  // The page fetches the next 25 only when the grid is scrolled into its last
  // ~10% (shouldFetchDownListings), then pulls scrollTop back up. So each pass
  // jumps to the very bottom and waits for `endindex` to advance. Verified
  // live 2026-12-28: endindex 100 → 125 → 150 … one fetch per jump.
  let passes = 0;
  let stuck = 0;
  while (passes < 200 && stuck < 3) {
    passes += 1;
    const before = await readCounters(surface);
    if (expected > 0 && seen.size >= expected) break;
    if (before.total > 0 && before.endindex >= before.total) break; // last row already loaded and absorbed

    await surface.evaluate(() => {
      const grid = document.getElementById("gridC");
      if (grid) grid.scrollTop = grid.scrollHeight;
    }).catch(() => {});

    let advanced = false;
    for (let spin = 0; spin < 16; spin += 1) {
      await pause(500);
      const c = await readCounters(surface);
      if (c.endindex > before.endindex && !c.running && !c.loading) {
        advanced = true;
        break;
      }
    }
    await pause(300); // let the new rows paint
    const sizeBefore = seen.size;
    await absorb();
    stuck = advanced ? 0 : stuck + 1;
    if (Math.floor(seen.size / 100) > Math.floor(sizeBefore / 100)) {
      config.log(`grid: ${seen.size}${expected ? ` of ${expected}` : ""} listings collected…`);
    }
  }
  await absorb();

  const rows = Array.from(seen.values());
  const complete = expected > 0 ? rows.length >= expected : rows.length > 0;
  config.log(`grid: collected ${rows.length}${expected ? ` of ${expected}` : ""}${complete ? "" : " — INCOMPLETE"}`);
  if (!complete) await dumpSurface(surface, "grid-incomplete");
  return { rows, expected, complete, passes };
}

// --- business cards ---------------------------------------------------------------

/**
 * A member's email/phone via the FlexMLS business-card popup — the only place
 * they appear. Best-effort: blanks on failure, never throws.
 */
export async function resolveBusinessCard(surface: FlexSurface, memberId: string, listingTechId = "") {
  const card = await surface
    .evaluate(
      async ({ memberId, listingTechId }) => {
        const w = window as unknown as {
          selectL?: (id: string, flag: boolean) => void;
          showBusinessCard?: (id: string, event: unknown) => void;
        };
        const clear = document.getElementById("buscardinnerds");
        if (clear) clear.innerHTML = "";
        try {
          if (listingTechId && typeof w.selectL === "function") w.selectL(listingTechId, false);
          if (typeof w.showBusinessCard === "function") w.showBusinessCard(memberId, { cancelBubble: true });
        } catch {
          /* signature is best-effort; read whatever rendered */
        }
        const started = Date.now();
        while (Date.now() - started < 3500) {
          const el = document.getElementById("buscardinnerds");
          const text = (el?.textContent || "").replace(/\s+/g, " ").trim();
          if (text && /(@|\d{3})/.test(text)) return { text, html: el?.innerHTML || "" };
          await new Promise((r) => setTimeout(r, 200));
        }
        const el = document.getElementById("buscardinnerds");
        return { text: (el?.textContent || "").replace(/\s+/g, " ").trim(), html: el?.innerHTML || "" };
      },
      { memberId, listingTechId },
    )
    .catch(() => ({ text: "", html: "" }));

  const email = (
    card.html.match(/mailto:([^"'<>\s]+@[^"'<>\s]+)/i)?.[1] ||
    card.text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] ||
    ""
  ).trim();
  const phone = (card.text.match(/\(?\d{3}\)?[-.\s]?\d{3}[-.\s]\d{4}/)?.[0] || "").trim();
  return { email, phone };
}
