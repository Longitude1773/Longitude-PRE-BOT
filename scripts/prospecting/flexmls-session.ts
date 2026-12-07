/**
 * FlexMLS session + saved-search grid helpers for the prospecting scripts.
 *
 * Adapted from scripts/stalled-outreach.ts (itself adapted from watch-mls.ts,
 * which exports nothing). stalled-outreach.ts is left untouched; this is the
 * importable copy so each new prospecting tool doesn't paste these again.
 *
 * Call configureFlexSession() once before using anything else.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync as readFileSyncNode } from "node:fs";
import { resolve } from "node:path";
import type { Frame, Page } from "playwright";

export const repoRoot = resolve(import.meta.dirname, "../..");

export function loadEnv() {
  try {
    for (const line of readFileSyncNode(resolve(repoRoot, ".env"), "utf8").split("\n")) {
      const i = line.indexOf("=");
      if (i > 0 && !line.trimStart().startsWith("#")) {
        const key = line.slice(0, i).trim();
        if (!process.env[key]) process.env[key] = line.slice(i + 1).trim();
      }
    }
  } catch {
    /* env supplied by the environment instead */
  }
}
loadEnv();

const baseUrl = process.env.FLEXMLS_URL;
const username = process.env.FLEXMLS_USERNAME;
const password = process.env.FLEXMLS_PASSWORD;
const flexmlsOpenIdUrl = process.env.FLEXMLS_OPENID_URL || "https://pc.flexmls.com/openid_rp?provider_id=44";
const flexmlsDashboardUrl =
  process.env.FLEXMLS_DASHBOARD_URL ||
  "https://pc.flexmls.com/cgi-bin/mainmenu.cgi?cmd=srv+flexdash/private_dashboard.html&command_line_mode=true&no_html_header=true";
const flexmlsSearchStepUrl =
  process.env.FLEXMLS_SEARCH_URL || "https://pc.flexmls.com/cgi-bin/mainmenu.cgi?cmd=url+search/list/step1.html";

export type FlexSurface = Page | Frame;

const config = { diagDir: resolve(repoRoot, "data/inbox/prospecting"), loginTimeoutMinutes: 15 };

export function configureFlexSession(options: { diagDir: string; loginTimeoutMinutes?: number }) {
  config.diagDir = options.diagDir;
  if (options.loginTimeoutMinutes) config.loginTimeoutMinutes = options.loginTimeoutMinutes;
}

export function log(message: string) {
  console.log(`${new Date().toISOString().slice(11, 19)}  ${message}`);
}

async function dump(label: string, html: string) {
  await mkdir(config.diagDir, { recursive: true });
  const path = resolve(config.diagDir, `${label}.html`);
  await writeFile(path, html);
  return path;
}

export async function dumpSurface(surface: FlexSurface, label: string) {
  const html = await surface.content().catch(() => "");
  if (!html) return "";
  return await dump(label, html);
}

// --- surface helpers (adapted from watch-mls.ts) -------------------------

export async function surfaceBodyText(surface: FlexSurface) {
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

/** True when a FlexMLS sign-in form is on screen. */
async function showsSignInForm(page: Page) {
  const body = await page.locator("body").innerText().catch(() => "");
  if (/sign in to your account|reset password/i.test(body)) return true;
  return await page.locator('input[type="password"]').first().isVisible().catch(() => false);
}

async function looksLoggedIn(page: Page) {
  // The sign-in page is itself served from pc.flexmls.com, so a hostname match
  // is NOT evidence of a session — checking the URL alone reports "logged in"
  // while staring at the login form, and every later step then fails somewhere
  // far from the cause.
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

/** Fill the FlexMLS sign-in form if it is on screen. */
async function submitCredentials(page: Page): Promise<boolean> {
  const passwordInput = page.locator('input[type="password"]').first();
  if (!(await passwordInput.isVisible().catch(() => false))) return false;
  if (!username || !password) throw new Error("FLEXMLS_USERNAME / FLEXMLS_PASSWORD are not set.");

  const usernameInput = page.locator('input[type="text"], input[name*="user" i], input[id*="user" i]').first();
  log("submitting credentials");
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
 * Sit on the security-code screen until a human finishes it. "Trust this
 * device" is ticked for them so this profile only ever needs one code — a
 * monthly job that texts a code every run is a job that gets skipped.
 */
async function waitOutTwoFactor(page: Page): Promise<void> {
  const body = await page.locator("body").innerText().catch(() => "");
  if (/trust this device/i.test(body)) {
    const trustBox = page.locator('input[type="checkbox"]').first();
    if (await trustBox.isVisible().catch(() => false)) {
      await trustBox.check().catch(() => {});
      log('checked "Trust this device" so future runs skip the code');
    }
  }

  const digits = body.match(/sent to \(?[#\d]{3}\)?[ -]?[#\d]{3}-?(\d{4})/);
  log("");
  log("  >>> FlexMLS is asking for a security code.");
  if (digits) log(`  >>> It was texted to the number ending ${digits[1]}.`);
  log("  >>> Enter it in the Chrome window that just opened.");
  log(`  >>> Waiting up to ${config.loginTimeoutMinutes} minutes.`);
  log("");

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
 * Drive the session to a logged-in FlexMLS surface from wherever it currently
 * is. Idempotent and safe to call repeatedly — the sign-in form can reappear
 * mid-flow (e.g. a live PCR portal cookie with a dead FlexMLS session), which
 * a one-shot login at startup silently fails to handle.
 *
 * Every branch ESCALATES rather than repeating: the portal home page does not
 * always render a FlexMLS link (it is a JS app, and the tile can be absent or
 * late), so retrying the click forever is a livelock. Direct navigation to the
 * OpenID entry point is tried first and is the reliable path — same approach
 * the watcher uses when the portal session is live but FlexMLS is not.
 */
export async function ensureSignedIn(page: Page): Promise<Page> {
  let active = page;
  const tries = new Map<string, number>();
  const used = (key: string, max = 2) => {
    const n = (tries.get(key) || 0) + 1;
    tries.set(key, n);
    return n > max;
  };

  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (await looksLoggedIn(active)) {
      if (attempt > 0) log("signed in to FlexMLS");
      return active;
    }

    const body = await active.locator("body").innerText().catch(() => "");

    if (/security code|verification code|trust this device/i.test(body)) {
      if (!used("2fa", 2)) {
        await waitOutTwoFactor(active);
        continue;
      }
    }

    if (!used("credentials", 2) && (await submitCredentials(active))) continue;

    // Direct OpenID handshake first — works whether or not the portal renders
    // its FlexMLS tile.
    if (!used("openid", 3)) {
      log("navigating to the FlexMLS OpenID entry point");
      await active.goto(flexmlsOpenIdUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
      await active.waitForTimeout(3000);
      continue;
    }

    // Only then fall back to clicking through the portal.
    if ((await isPortalHome(active)) && !used("portal", 1)) {
      log("in the PCR portal, looking for a FlexMLS link");
      const next = await enterFlexmlsFromPortal(active);
      if (next !== active) active = next;
      await active.waitForTimeout(2500);
      continue;
    }

    if (!used("dashboard", 1)) {
      await active.goto(flexmlsDashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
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

  await dumpSurface(active, "sign-in-failed");
  throw new Error(
    `Could not reach a signed-in FlexMLS page (url: ${active.url()}). Dump: ${config.diagDir}`,
  );
}

export async function loginIfNeeded(page: Page): Promise<Page> {
  if (!baseUrl) throw new Error("FLEXMLS_URL is not set.");
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  return await ensureSignedIn(page);
}

/**
 * Who does FlexMLS think we are?
 *
 * The dashboard's `user_data_obj` carries no name or email — only permissions
 * and ids — so `tech_id` (the member record) is the stable identity signal and
 * the one worth comparing across runs. Name/email/slug are opportunistic: they
 * appear on the search-results page (`agent_email_addr`) but not on the
 * dashboard, so treat a miss there as "not on this page", not "not logged in".
 */
export async function readSignedInIdentity(surface: FlexSurface) {
  const ids = await surface.evaluate(() => {
    const w = window as unknown as { user_data_obj?: Record<string, unknown> };
    const u = w.user_data_obj || {};
    return {
      techId: String(u.tech_id || ""),
      maTechId: String(u.ma_tech_id || ""),
      groupTechId: String(u.group_tech_id || ""),
      accountType: String(u.account_type || ""),
      canAddListings: String(u.can_add_listings ?? ""),
      cdomEnabled: String(u.cdom_enabled ?? ""),
      adomEnabled: String(u.adom_enabled ?? ""),
    };
  }).catch(() => ({
    techId: "", maTechId: "", groupTechId: "", accountType: "",
    canAddListings: "", cdomEnabled: "", adomEnabled: "",
  }));

  const html = await surface.content().catch(() => "");
  const email = html.match(/agent_email_addr\s*=\s*"([^"]+)"/)?.[1] || "";
  const slug = html.match(/my\.flexmls\.com\/([A-Za-z0-9_-]+)\//)?.[1] || "";

  // FlexMLS tech ids are timestamp-prefixed: YYYYMMDDHHMMSS…
  const created = ids.techId.match(/^(\d{4})(\d{2})(\d{2})/);
  const createdAt = created ? `${created[1]}-${created[2]}-${created[3]}` : "";

  return { ...ids, email, slug, createdAt };
}

// --- saved search navigation ---------------------------------------------

export async function gotoDashboard(page: Page): Promise<Page> {
  let active = await ensureSignedIn(page);
  await active.goto(flexmlsDashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  await active.waitForTimeout(3000);
  // Navigating can bounce us back to the sign-in form; re-assert, then return.
  active = await ensureSignedIn(active);
  if (!active.url().includes("private_dashboard")) {
    await active.goto(flexmlsDashboardUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
    await active.waitForTimeout(2500);
  }
  return active;
}

/**
 * Open the saved search. Layered strategies, because the Saved Searches
 * dashboard gadget renders client-side and its row markup could not be
 * captured before the search existed.
 */
export async function openSavedSearch(page: Page, name: string): Promise<{ surface: FlexSurface; strategy: string }> {
  const active = await gotoDashboard(page);
  let surface = await findFlexSurface(active);

  // Give the saved_search portlet time to finish its AJAX render.
  for (let i = 0; i < 10; i += 1) {
    const body = await surfaceBodyText(surface);
    if (body.includes(name) || body.includes("Saved Searches")) break;
    await active.waitForTimeout(1000);
    surface = await findFlexSurface(active);
  }
  await dumpSurface(surface, "dashboard");

  const attempts: Array<{ strategy: string; run: () => Promise<void> }> = [
    {
      strategy: "gadget-exact-link",
      run: async () => {
        await surface.locator(`a:text-is("${name}")`).first().click({ timeout: 8000 });
      },
    },
    {
      strategy: "gadget-loose-link",
      run: async () => {
        await surface.locator(`a:has-text("${name}")`).first().click({ timeout: 8000 });
      },
    },
    {
      strategy: "gadget-any-clickable",
      run: async () => {
        await surface.locator(`text="${name}"`).first().click({ timeout: 8000 });
      },
    },
    {
      strategy: "search-screen",
      run: async () => {
        await active.goto(flexmlsSearchStepUrl, { waitUntil: "domcontentloaded" });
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
        log(`opened saved search "${name}" via ${attempt.strategy}`);
        return { surface: next, strategy: attempt.strategy };
      }
    } catch {
      /* try the next strategy */
    }
    surface = await findFlexSurface(active);
  }

  const path = await dumpSurface(surface, "saved-search-not-opened");
  throw new Error(
    `Could not open the saved search "${name}". Dump: ${path}\n` +
      "Check the name matches exactly and that it shows in the dashboard's Saved Searches gadget.",
  );
}

async function hasResults(surface: FlexSurface) {
  const count = await surface.locator("tr.listing").count().catch(() => 0);
  if (count > 0) return true;
  const body = await surfaceBodyText(surface);
  return body.includes("Results:") && count > 0;
}

export async function readExpectedCount(surface: FlexSurface): Promise<number> {
  const text = await surface.locator("#matchesdiv").first().innerText().catch(() => "");
  const n = Number((text || "").replace(/[^\d]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The grid renders ~100 rows and lazy-loads the rest as you reach the bottom
 * (the `#morelistingstop` / `#morelistingsbot` spinners mark a load in
 * flight). Scroll until the count reaches the search's match total or stops
 * growing across several patient passes.
 */
export async function loadAllRows(surface: FlexSurface, expected: number) {
  const pause = (ms: number) =>
    "waitForTimeout" in surface ? surface.waitForTimeout(ms) : new Promise((r) => setTimeout(r, ms));

  let previous = -1;
  let stable = 0;

  for (let pass = 0; pass < 200 && stable < 4; pass += 1) {
    const count = await surface.locator("tr.listing").count().catch(() => 0);
    if (expected > 0 && count >= expected) {
      log(`grid: ${count} rows loaded (matches the search total)`);
      return count;
    }
    if (count === previous) stable += 1;
    else {
      stable = 0;
      if (count > 0 && count % 100 === 0) log(`grid: ${count}${expected ? ` of ${expected}` : ""} rows loaded…`);
    }
    previous = count;

    await surface.evaluate(() => {
      const rows = document.querySelectorAll("tr.listing");
      rows[rows.length - 1]?.scrollIntoView({ block: "end" });
      window.scrollTo(0, document.body.scrollHeight);
      for (const el of Array.from(document.querySelectorAll("div, section"))) {
        const node = el as HTMLElement;
        if (node.scrollHeight > node.clientHeight + 50) node.scrollTop = node.scrollHeight;
      }
    }).catch(() => {});

    const more = surface.locator('a:has-text("Load More"), button:has-text("Load More")').first();
    if (await more.isVisible().catch(() => false)) await more.click().catch(() => {});

    await pause(2000);

    // Wait out an in-flight lazy load rather than counting it as "stable".
    for (let spin = 0; spin < 15; spin += 1) {
      const loading = await surface.evaluate(() => {
        const ids = ["morelistingstop", "morelistingsbot", "loadingdiv"];
        return ids.some((id) => {
          const el = document.getElementById(id);
          return Boolean(el && el.style.display !== "none");
        });
      }).catch(() => false);
      if (!loading) break;
      stable = 0;
      await pause(1000);
    }
  }

  const count = await surface.locator("tr.listing").count().catch(() => 0);
  if (expected > 0 && count < expected) {
    log(`WARNING: loaded ${count} rows but the search reports ${expected} matches`);
  }
  return count;
}

/** Header column names, e.g. ["mls","status","price","address","dom","cdom",...]. */


/** Header column names, e.g. ["mls","status","price","address",...]. */
export async function readColumnNames(surface: FlexSurface): Promise<string[]> {
  return await surface.evaluate(() => {
    const names = new Set<string>();
    for (const el of Array.from(document.querySelectorAll("span.heading[data-column-name]"))) {
      const n = el.getAttribute("data-column-name");
      if (n) names.add(n);
    }
    for (const el of Array.from(document.querySelectorAll('th[class*="column_"]'))) {
      const m = (el.className || "").match(/column_([a-z0-9_]+)/i);
      if (m) names.add(m[1]);
    }
    return Array.from(names);
  }).catch(() => [] as string[]);
}

export type MemberLink = { text: string; memberId: string; listingTechId: string };

export type GenericGridRow = {
  mlsNumber: string;
  address: string;
  cityStateZip: string;
  /** Visible text of every `column_<name>` cell, keyed by <name>. */
  cells: Record<string, string>;
  /**
   * Every link in a cell, keyed by column name. Member columns (listing
   * member, selling member, …) list agent, office, co-agent, co-office in
   * that order; an agent link's onclick carries the business-card ids.
   */
  links: Record<string, MemberLink[]>;
};

/**
 * Read the grid without assuming which columns the display template carries.
 * Cells are addressed by their `column_<name>` class, never by position.
 */
export async function extractGenericRows(surface: FlexSurface): Promise<GenericGridRow[]> {
  return await surface.evaluate(() => {
    // NOTE: no named function expressions in here — tsx compiles them into
    // calls to esbuild's `__name` helper, which the page does not define.
    const out = [];
    for (const row of Array.from(document.querySelectorAll("tr.listing")) as HTMLElement[]) {
      const cells: Record<string, string> = {};
      const links: Record<string, Array<{ text: string; memberId: string; listingTechId: string }>> = {};
      for (const td of Array.from(row.querySelectorAll('td[class*="column_"]'))) {
        const m = (td.className || "").match(/column_([a-z0-9_]+)/i);
        if (!m) continue;
        cells[m[1]] = (td.textContent || "").replace(/\s+/g, " ").trim();
        const found = Array.from(td.querySelectorAll("a"))
          .map((a) => {
            const onclick = a.getAttribute("onclick") || "";
            return {
              text: (a.textContent || "").replace(/\s+/g, " ").trim(),
              memberId: (onclick.match(/showBusinessCard\('([^']+)'/) || [])[1] || "",
              listingTechId: (onclick.match(/selectL\('([^']+)'/) || [])[1] || "",
            };
          })
          .filter((l) => l.text);
        if (found.length) links[m[1]] = found;
      }

      const actionEl = row.querySelector(".triangle_down_icon_span");
      const mlsAnchor = row.querySelector('a#listingNumberAnchor, .column_mls a[title="View details"]');
      const mlsNumber =
        (actionEl?.getAttribute("list_nbr") || "").replace(/\s+/g, " ").trim() ||
        (mlsAnchor?.textContent || "").replace(/\s+/g, " ").trim() ||
        (cells.list_nbr || cells.mls || "").trim();
      const address =
        (row.querySelector('span[ls="address"], .column_address [ls="address"]')?.textContent || "")
          .replace(/\s+/g, " ").trim() || (cells.address || "").trim();
      const cityStateZip = (row.querySelector('span[ls="csz"]')?.textContent || "").replace(/\s+/g, " ").trim();

      if (!mlsNumber) continue;
      out.push({ mlsNumber, address, cityStateZip, cells, links });
    }
    return out;
  });
}

/**
 * Agent email/phone via the FlexMLS business-card popup — the only place they
 * appear. Best-effort: a failure leaves the fields blank, never throws.
 */
export async function resolveBusinessCard(surface: FlexSurface, memberId: string, listingTechId: string) {
  const card = await surface.evaluate(async ({ memberId, listingTechId }) => {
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
  }, { memberId, listingTechId }).catch(() => ({ text: "", html: "" }));

  const email = (
    card.html.match(/mailto:([^"'<>\s]+@[^"'<>\s]+)/i)?.[1] ||
    card.text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] ||
    ""
  ).trim();
  const phone = (card.text.match(/\(?\d{3}\)?[-.\s]?\d{3}[-.\s]\d{4}/)?.[0] || "").trim();
  return { email, phone };
}

/**
 * Collect every row of a results grid, however large.
 *
 * The FlexMLS grid is VIRTUALIZED (searchresults.js): #gridC holds a sliding
 * window of ~50–100 rows, `scrollCall` fetches 25 more (`getListings`) when
 * you near the bottom and drops rows off the top. So "scroll until the DOM has
 * N rows" never gets past the first window — rows must be harvested on every
 * step, de-duplicated by MLS number. The page's `alreadyrunning` global is
 * true while a fetch is in flight.
 */
export async function harvestVirtualGrid(surface: FlexSurface, expected: number, maxStalls = 6) {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const seen = new Map<string, GenericGridRow>();
  let stalls = 0;
  let lastSize = -1;

  while (stalls < maxStalls) {
    for (const row of await extractGenericRows(surface)) seen.set(row.mlsNumber, row);
    if (expected > 0 && seen.size >= expected) break;
    if (seen.size === lastSize) stalls += 1;
    else stalls = 0;
    if (seen.size !== lastSize && seen.size % 250 < 25) log(`grid: ${seen.size}${expected ? ` of ${expected}` : ""} rows read…`);
    lastSize = seen.size;

    await surface.evaluate(() => {
      const c = document.getElementById("gridC");
      if (c) c.scrollTop = c.scrollHeight;
    }).catch(() => {});
    await pause(400);
    for (let i = 0; i < 40; i += 1) {
      const busy = await surface.evaluate(() => Boolean((window as unknown as { alreadyrunning?: boolean }).alreadyrunning)).catch(() => false);
      if (!busy) break;
      await pause(250);
    }
  }
  return Array.from(seen.values());
}
