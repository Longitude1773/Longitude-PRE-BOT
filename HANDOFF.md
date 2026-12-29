# HANDOFF

> Rolling status from the previous session. Read alongside `ANCHOR.md` (durable
> architecture) at the start of each session. Update the top section when you finish
> meaningful work.

## Current status — 2026-12-28 — deal watcher, Step A (dry run) built

New, separate job: `scripts/deal-watcher.ts` tracks Under Contract/Pending → Closed deals
in our geo and works out the HubSpot task for the **buyer's** agent. **Step A is a dry
run**: it reads FlexMLS, Supabase and HubSpot, writes the `deals` table + a daily CSV, and
posts a summary of what it *would* do to **#team-pre-requests**. No HubSpot writes;
`DEALS_LIVE=true` (Step B) is refused. It does not import or change `watch-mls.ts` or the
approve handler.

**Files:** `scripts/deal-watcher.ts` (run), `scripts/deal-watcher-lib.ts` (pure logic,
32 tests in `deal-watcher-lib.test.ts`), `scripts/flexmls-session.ts` (shared FlexMLS
session + grid collector), `sql/2026-12-28-deals.sql`,
`deploy/launchd/com.longitude.pre-bot.deals.plist` (05:30 MT daily), `.env.example`
(`MIN_LIST_PRICE`, `DEALS_DRY_RUN_UNTIL`).

**Erik's rules (2026-12-23/28), all encoded + tested:**
- Deal = MLS # + buyer's agent (FlexMLS member id). New buyer's agent = new deal.
- Nightly rental Yes → STR templates; No **or blank** → Second Home. When we have *no*
  value at all (listing not in Supabase), it's still Second Home but flagged in the summary
  and task body ("nightly rental NOT on file").
- `MIN_LIST_PRICE` (default 1,000,000) filters **entry** at Pending on **list** price only;
  tracked deals always get their closing check.
- Closing: reply after the pending task → log only (wins even if the task is open);
  no reply + task completed → Closed follow-up task; no reply + task open → switch it.
- Left pending without closing (back to Active / withdrawn / expired / cancelled) → cancel
  = `COMPLETED` + "[CANCELLED – back to Active]" prefix (HubSpot has no cancelled status).
- Co-buyer agent and dual agency go **in the task body**. Closings with no pending on
  record → "untracked", no task. Step A rows become `mode='baseline'` at go-live; no
  retroactive tasks.
- **Sold price never enters.** On a *Closed* row FlexMLS's "Price" column **is the sold
  price**. The Closed grid is read through a column allowlist with no price column, and no
  type/column holds sold price. Erik removed Sold Price and Sold Price/SqFt from the
  saved searches' grid. **As of 2026-12-28 21:51 the grid still shows "SP/LP Ratio"
  (populated on closed rows) and no Nightly Rental column**, though Erik had edited "the
  report". Those edits likely went to a different template than the results-grid display.
  Harmless, since neither column is in the allowlist, but worth fixing in FlexMLS.

**FlexMLS facts learned (discovery 2026-12-28):**
- Saved searches (Erik's login): **"Deals UC"** (Pending, no date filter, ~493 rows,
  mostly long-pending DV East Village / Mayflower presales) and **"Deals Closed"** (last
  7 days). The pending date is `status_change_date`.
- Buyer's agent = `column_sell_agent_id` ("Selling Member", 2nd link = co-agent), 100%
  populated at Pending and Closed. Email/phone via `showBusinessCard(memberId)`: 21/24
  emails in samples. **`column_sell_agency_id`'s card returns the broker's office email —
  never use it for the agent.** "Non Member Licensee" (`non@non-member.com`) = out-of-MLS
  agent, treated as no email.
- **The results grid is virtualized** (~100 rows in the DOM; scrolling to the bottom of
  `#gridC` fetches 25 more and drops rows off the top). Counting DOM rows stalls at 100.
  `collectGridRows()` jumps to the bottom, waits for `window.endindex` to advance, and
  accumulates by row id: 493/493 in ~20s. **`stalled-outreach.ts`'s `loadAllRows` has the
  same 100-row bug** and should move onto `flexmls-session.ts` before its next use.
- Statuses: "Pending", "Pending - Status Change", "Closed", "Closed - Status Change".

**Safety rails:** exits are only inferred when both grids loaded completely *and* the last
successful run was ≤6 days ago. Upserts are keyed on `deal_id`, so reruns are safe. 2FA
never goes through Slack (the watcher would consume the code): the job posts an alert and
you run `--login` on the Mini. It stops itself after `DEALS_DRY_RUN_UNTIL`, with one
"finished" post.

**Rehearsal (laptop, `--no-slack --no-db`, 2026-12-28):** 493/493 + 17/17 rows; 11 new
pendings (5 STR with approved-PRE links, 6 second home), 3 filtered under $1M, 2 Non Member
Licensee alerts, 1 dual agency, 17 untracked closings (expected on day 1).

### ⚠️ One FlexMLS sign-in ends the other session (found 2026-12-29)
A fresh credential sign-in on Erik's FlexMLS account ends any other FlexMLS session. The
deal watcher signs in fresh every run, so it logged the always-on watcher out — 12/28
~14:00 MT (laptop testing) and 12/29 13:20 MT (rehearsals/probes here). The watcher then
sat on the Tangilla "Sign in to your account" form all afternoon: `loggedIn=false
hotSheet=0`, pipeline alerts `logged-out` / `hot-sheet-empty`, and the 15:00 open-house run
failed ("#from_date not found"). It only recovered when the PCR portal session expired
overnight, because `loginIfNeeded` fills credentials only when the *portal* is signed out.
- **Fixed (`watch-mls.ts`, `signInAgainAtSsoForm`):** after the portal → FlexMLS hop, a
  visible sign-in form gets the credentials again (2FA page → the usual Slack code flow).
  Verified live 16:07 MT: `FlexMLS session ended elsewhere; signing in again` →
  `re-sign-in succeeded` → hot sheet 17/17, 4 backlogged evals posted. Open-house rerun
  built the 12/30 tracker (40 open houses).
- A kick now costs the watcher at most one scan (30 min). The 05:30 deal run is outside
  the 07:00–19:00 scan window, so normally there's no overlap. **Don't run deal-watcher
  rehearsals or probes during scan hours** anyway.
- Unknown: whether the bots' sign-ins also bump Erik's own FlexMLS browser sessions.

### Mini deploy log (2026-12-29)
- Mini moved to `main` (it had been sitting on `prospecting-owner-leads`, now merged), the
  12/21 hot-sheet fix (`5364bd5`) and the PDF contact edits committed; ANCHOR has
  laptop ↔ Mini sync rules. `.env`: `MIN_LIST_PRICE=1000000`, `DEALS_DRY_RUN_UNTIL=2027-01-05`.
- `--login` done (device trusted). Rehearsal: UC 494/494, Closed 14/14, 9 new pendings
  (4 STR / 5 second home, 2 "nightly rental not on file"), 3 under $1M, 14 untracked
  closings, 2 Non Member Licensee. No sold price in the CSV (closed rows have no price).
  Later 2026-12-29: Erik fixed the display templates — both grids now show "Nightly
  Rental Allowed" (`userdefined53`; UC 390 Y / 103 N, Closed 13 Y / 3 N, no blanks), so
  deal type comes from the MLS row, not Supabase. SP/LP Ratio is now gone from both grids
  (re-checked 2026-12-29). The template
  also has "Minimum Number of Days for Nightly Rental"; `nightlyRentalColumn` now prefers the
  exact "Nightly Rental Allowed" label and never takes a minimum/days header.
- **Fixed:** a `--no-db` rehearsal wrote an `ok:true` run record, which counted as a real
  run (exit check + dry-run day number) — it now writes none, and its CSV goes to
  `<date>.rehearsal.csv`.
- Watcher unaffected by the second session: 19:47 scan `session already authenticated`,
  `hotSheet=18 parsed=18/18`.
- launchd `com.longitude.pre-bot.deals` installed 2026-12-29; first run **2026-12-30 05:30**
  (7 runs through 2027-01-05). Next: verify that run (post, run record ok, `deals` rows
  `mode=dry_run`, watcher heartbeat after 07:00).

### To go live with Step A on the Mini (steps 1–5 done 2026-12-29, see above)
1. ✅ **DONE 2026-12-28:** `sql/2026-12-28-deals.sql` applied (via the Supabase connector,
   migration `deals_table`).
2. Deploy as usual (`./scripts/deploy-pull.sh`). No service restart is needed; it's a new
   scheduled job.
3. Mini `.env`: `MIN_LIST_PRICE=1000000`, `DEALS_DRY_RUN_UNTIL=<first run + 6 days>`.
4. `npx tsx scripts/deal-watcher.ts --login` on the Mini (one 2FA code, typed in the window).
5. Install the plist (see `deploy/launchd/README.md`).

### Still to decide / build (Step B)
- HubSpot contact properties (`last_deal_*`) and the four Sales Templates must exist first.
- Step B: create/update/cancel tasks; `mode='baseline'` handling for dry-run rows.
- A **Nightly Rental Allowed** column in the "Deals UC" display template (if FlexMLS offers
  it) would replace the Supabase fallback; the code picks it up automatically by header label.

---

## 2026-12-04 — Prospecting "Way 2": owner-leads sheet filler (new, standalone)

`scripts/prospecting/owner-leads.ts` fills Most Recent Sale Date / Sold amount / Buying
Agent (+ `Sale MLS #` in col M) into the "Upper Norfolk Target Homes" Google Sheet from the
FlexMLS saved search **"Sold Homes 2010 - present"** (Closed, Area = 01 - Old Town, 2,880
rows). First run done: 24 of 38 matched, written. Not wired to launchd, watcher or gateway.

- Own profile `.playwright/flexmls-prospecting-profile` (2FA done, device trusted).
- Shared helpers in `scripts/prospecting/flexmls-session.ts` (copied from
  stalled-outreach.ts, which is untouched).
- **The results grid is virtualized** (`#gridC`, 25-row fetches, rows dropped off the top):
  `loadAllRows` in stalled-outreach.ts can never exceed the first window (~100 rows).
  `harvestVirtualGrid` reads rows on every scroll step instead. stalled-outreach has the
  same latent bug for any search over ~100 results.
- Column map on a Closed row: `sold_date`, `price` (= sold price), `sell_agent_id` /
  `sell_agency_id` (buyer's agent / office). Bare "$" = price not disclosed.
- Matching is number + street name; MLS writes "Upper Norfolk" and number ranges
  ("314-312 Norfolk") — handled in `addressKeys`. Refuses to write if the harvest is short.

---

## 2026-11-20 — Codex quota cap again (Slack said "authentication failed")

**Cause:** `~/.hermes/auth.json` → `last_status: exhausted`, `429 usage_limit_reached`,
cap hit 12:17 MT, reset `last_error_reset_at` = 14:50 MT. Not auth; did not re-login.

**What burned the window:** 9 eval threads worked between 10:43 and 12:17 (mostly tier
corrections), 8–30 model calls each, ~4.75M cache-read + ~340k fresh input tokens (from
`state.db` `sessions`). Two multipliers, one fixed:

- **Fixed — the bot's skill had outgrown the tool-result limit.**
  `.hermes-runtime/skills/devops/str-revenue-bot-operations/SKILL.md` had grown to 100,136
  chars. `skill_view` results over 100k (`DEFAULT_RESULT_SIZE_CHARS`,
  `tools/budget_config.py`) are spilled to a temp file and the agent gets a 1.5k preview,
  so on 6 sessions today it ran **without its own operating instructions** and
  reverse-engineered `handle-thread-reply.ts` / `lib.ts` / `underwrite.ts` instead (30
  `read_file` + ~20 `search_files`). The background self-improvement review also
  tool-looped on the 100k skill-size cap 7 times. Moved the 46-line reference index into
  `references/INDEX.md` (pointer left in SKILL.md) → 85k chars. Backup:
  `SKILL.md.bak-20261120`. **Keep it under ~90k**; the agent's own patches grow it.
- **Fixed — tier corrections had no deterministic path.** `parseAdjustmentRequest` had no
  tier rule ("this is tier 1. Set balanace to 27,400" → `question`), so each one was
  improvised by the agent (e.g. the untracked `scripts/recalibrate-12604999.ts`). Now
  `scripts/workflows/tier-correction.ts` (wired into `handle-thread-reply.ts`):
  - "this is tier N" → re-underwrite from the tier-N grid cell exactly like a fresh eval
    (`projectMedium` → `buildScenario` → locked spread), rebuild methodology with the tier
    attributed to the reviewer, update the narrative revenue, rescale the synthetic
    `market-knowledge` benchmark comps (vendor comps untouched). Logged as
    `classification-tier`.
  - "tier N, set balanced to X" → X applied on top of the re-underwrite.
  - "tier N … numbers look right / keep the numbers" → classification only.
  - Questions ("why is this tier 1?") still route to `question`; two asserted tiers →
    clarify; negations ("not tier 1", "from tier 1 to …") are skipped. Downgrading out of
    `East Basin (Promontory Tier 3-4)` moves to `East Basin`. No recognized sub-market →
    clarify instead of guessing.
  - `--dry-run` now prints category, reasoning, tier and the three revenues.
  - `parseBalancedRevenueTarget` accepts common misspellings (balanace, balnced, …).
  - `buildScenario` / `buildSupportedMethodology` are now exported from `underwrite.ts`.
  - Tests: `tier-correction.test.ts` (10, in `autoresearch.checks.sh`; 77/77 pass).
  - Agent told to use it: `HERMES.md` step 3, SKILL.md header, and a "superseded" note on
    `references/classification-recalibration.md` + `combined-review-corrections.md`
    (backups `*.bak-20261120`). Gateway restarted so HERMES.md takes effect (it is read
    into `HERMES_EPHEMERAL_SYSTEM_PROMPT` at start).
  - Not covered: market/sub-market and amenity corrections still go to the agent.

**HubSpot PRE task now goes to the Slack approver.** Spencer Sanders took over most PRE
approvals. `handle-thread-reply` passes `--user` to `approve-eval`, which passes
`approvedBy` to `createAgentTaskForListing`; `HUBSPOT_OWNER_BY_SLACK_USER` in
`scripts/hubspot-agent-task.ts` maps Slack id → HubSpot owner id (Erik `U053T09V88P` →
`80608210`, Spencer `U04KN0PHWTB` → `159240868`). Unknown/missing approver → default owner
(`HUBSPOT_TASK_OWNER_ID`, else Erik). Add a row when someone new approves. The bot's
private app lacks `crm.objects.owners.read`, so owner ids were looked up via the HubSpot
connector, not the API. Already-created tasks are not reassigned. CLI: `--approved-by
<slack-id>`. Verified by dry run on MLS 12605064 for all four cases; not yet exercised by
a live approval.

**Seasonality curves (three monthly shapes).** `scripts/workflows/seasonality.ts` holds
Erik's monthly revenue shares (each row sums to 100):

| Curve | Jan–Dec % | Winter / Summer / Shoulder |
|---|---|---|
| standard (default) | 16 15 14 2 3 9 11 9 4 3 4 10 | 55 / 29 / 16 |
| ski-heavy | 19 18 17 2 3 6 8 6 4 2 4 11 | 65 / 20 / 15 |
| summer-heavy | 11 10 10 2 5 12 14 12 9 3 4 8 | 39 / 38 / 23 |

- Replies: "approve ski-heavy" / "approve summer-heavy" reshape → save next version
  (`seasonality` in Adjustments) → approve → PDF, one step. "ski-heavy" / "summer-heavy" /
  "standard curve" alone = adjustment that reposts numbers. Plain "approve" unchanged.
  Logic in `reply-adjustments.ts` (tier → number → curve, curve last since it only
  re-spreads months); `handle-thread-reply.ts` uses it.
- Annual level is unchanged: `buildSeasonalScenario` still computes the annual figure
  from the old curve's ADR/occupancy multipliers, then spreads it by the shares. Monthly
  occupancy follows the curve (capped 18–90%, 0.6 of the swing); ADR = revenue ÷
  (occupancy × days), so peak months show higher rates, not >100% occupancy (the shares
  would otherwise need 97–116% Feb occupancy at 65% base).
- Both old copies of the fixed curve are gone (`underwrite.ts`, `process-mls-review-queue.ts`
  now call `buildSeasonalScenario`). **Every new PRE uses the new Standard** — Dec ~13% →
  10%, Jan–Mar up. The watcher spawns the queue script per run, so no restart needed.
- The curve is saved as `seasonalityProfile` on the eval JSON (no DB column; the monthly
  rows carry the shape). Tier re-underwrites rebuild with it; scale/set adjustments keep
  it. Non-standard curves add a `Seasonality:` line to the methodology.
- `roundProjectionRevenue` now rounds months to hundreds by largest remainder so the 12
  months always sum exactly to the annual figure (they used to drift a few hundred).
- HubSpot: a re-approval writes a new version row in the same thread; the task step now
  also skips when any row with the same `slack_timestamp` already has a task, so
  re-approving (reshape or adjustment) no longer creates a second task. Separate threads
  for the same MLS still get their own.
- Verified: 87/87 checks + the 63 other tests pass, tsc clean; dry runs on thread
  `1794520046.317229` (months sum to $27,400 for every curve); scratch PDFs for both
  curves render the new chart shape. Not yet exercised by a live approval.
- Gateway restarted 15:01 MT (launchd kickstart, idle since 12:32) so the HERMES.md
  curve wording is in the system prompt. At restart `auth.json` still read `exhausted`
  from the 12:17 cap although `last_error_reset_at` (14:50) had passed — the marker only
  updates on the next model call, so it is stale, not a new fault.

Also seen: one transient Slack `invalid_auth` from `scripts/slack.ts` at 10:50; both bot
tokens pass `auth.test` afterward and it appears nowhere else.

## Previous status — 2026-10-20 — watcher hung 6 days on one Zillow scrape (fixed + guarded)

**Symptom:** the pipeline stall alert (`heartbeat-stale`) posted every 6h from Oct 14 on.
`launchctl list` showed the watcher with a live PID the whole time; `mls-watch-state.json`
was last written **2026-10-14 10:21:56 MT**.

**Cause: one Zillow scrape command never settled.** The last log line before the freeze is
`10:51:41 MT handling zillow scrape command … 1399-Park-Ave-1` (a Slack request at 10:50).
Commands run inline in the watcher's single loop (`processWatcherCommands` is awaited from
the main loop *and* from every 2s idle slice), so that one await blocked every later scan
and every later request for six days. Node sat at 0% CPU awaiting a promise; one Chromium
renderer had burned ~750 CPU-minutes — a wedged page. The Zillow page *does* get
`setDefaultTimeout(20000)` (in `getZillowWarmPage`), but `page.evaluate` (used by
`isZillowBlocked` / extraction), `bringToFront`, `page.content()` and CDP sends (MHTML
export) ignore it, and the Supabase status write had no timeout either. Which one hung is
not provable after the fact; the fix doesn't depend on knowing.

**Fix (in `scripts/watch-mls.ts`), two layers:**
- `runCommandWithTimeout` — every command is raced against `WATCHER_COMMAND_TIMEOUT_MS`
  (default **10 min**; measured maxima: MLS scrape 34s, open-house report 3.8 min, Zillow
  by design ≤ ~5 min incl. the 3-min captcha wait). On timeout it writes an `ok:false`
  command result, marks the on-demand request failed, then restarts.
- A loop watchdog (`setInterval`, 60s) — if `markLoopProgress` hasn't been stamped for
  `WATCHER_STALL_TIMEOUT_MS` (default **30 min**), restart. Catches a hang inside
  `scanOnce` too, not just commands.
- `restartForHang` posts a Slack alert, closes sessions (bounded 15s — a wedged renderer can
  hang `close()`), then `pkill -9 -f user-data-dir=<profile>` for all three profiles,
  then `exit(1)` for launchd `KeepAlive`. The pkill matters: Playwright starts Chromium in
  its **own process group**, so launchd won't reap it, and a surviving browser holds the
  profile lock the next launch needs. Verified the pattern matches the live FlexMLS
  Chromium and Zillow Chrome and not the personal Chrome. Verified the timeout → result →
  bounded-close → `exit 1` path with a scratch harness (never-settling command *and*
  never-settling `close()`): exit after ~17s.

**Nothing to re-run.** The 4 commands queued behind the hang were set aside to
`data/inbox/mls-commands.jsonl.stale-20261020` before the restart. Both properties were
already handled by hand in Slack while the watcher was down: 1399 Park Ave #1 got an
approved PRE on 10-14 (from the Unit 5 FlexMLS link), and 2344 W 3000 S (MLS 12503957)
got the standard PRE at Balanced $575,000 on 10-19 (thread `1792434650.547599` in
`#team-pre-requests`). After restart the first scan posted the 7 evals that had backed up.

**Also changed this session:**
- **Logs moved out of `/tmp` → `~/Library/Logs/longitude-pre-bot/`** (same filenames). macOS
  `periodic` deletes `/tmp` files whose atime/mtime/ctime are all > 3 days old, i.e.
  exactly the log of a process that has stalled — `/tmp/str-mls-watch.log` was unlinked
  mid-incident. All 5 plists updated and reinstalled, existing logs moved, docs/alert text
  updated. Note the watcher *also* writes `data/inbox/mls-watch.log` (via `logLine`),
  which was never at risk. Neither location rotates; the gateway log is ~315 MB, almost all
  `Session is closed` noise.
- **Debug snapshot pruning** — `scripts/prune-debug-artifacts.ts` (`--dry-run` supported).
  `html-debug` had 609k files / 52 GB, never cleaned. Keeps html-debug 7 days, mhtml 14
  days, and **always keeps any mhtml the link-healing queue references** (heal-mls-links
  re-reads them; refs go back to July). The watcher runs it in the background once per 24h
  (first loop after start). First run freed ~57 GB.
- **Recovering a deleted-but-open log:** `kill -USR1 <node pid>` opens the inspector on
  `127.0.0.1:9229`; `Runtime.evaluate` of
  `process.getBuiltinModule('fs').copyFileSync('/dev/fd/1', '<out>')` copies the
  process's own stdout file. Harmless to the running process.

**Found, not fixed:** `on_demand_requests` does not exist in Supabase (PostgREST
`PGRST205`; it suggests `eval_requests`). Every `markOnDemandRequestForCommand` call fails
and is swallowed by `.catch(() => {})`, so request status tracking is silently a no-op.
`sql/2026-04-14-on-demand-requests.sql` has never been applied (or was dropped).

## Previous status — 2026-10-12 — Slack "Provider authentication failed" = Codex quota, NOT auth

**Symptom:** every bot request in Slack returns
`⚠️ Provider authentication failed. Check the configured credentials; raw provider details
are in the gateway logs.` Bot had worked normally all morning.

**Actual cause: the ChatGPT Codex 5-hour usage cap was exhausted.** Nothing was wrong with
any credential. `~/.hermes/auth.json` → `credential_pool["openai-codex"][0]` said so:

```
last_status          = exhausted
last_error_code      = 429
last_error_reason    = usage_limit_reached
last_error_reset_at  = 2026-10-12 15:38:38 local
last_refresh         = 2026-10-12 10:38:33 local   <- OAuth refreshed fine, 1h before the cap
```

And the gateway log, explicitly: `Codex provider quota exhausted (429); retry after 14023s.`
**`Credentials are still valid.`** Plan `plus`, `limit_window_minutes: 300`.

### Do NOT re-authenticate on this symptom

`hermes auth` / re-login cannot help a quota cap, and Codex *login* endpoints 429 on their
own (`hermes_cli/auth.py:7090`) — so re-auth attempts can manufacture a second, real
failure on top of the first. **Check `auth.json`'s `last_status` / `last_error_reset_at`
before touching credentials.** A red herring to expect: `auth.json`'s mtime updates at the
moment of the 429 (the framework stamps the `exhausted` marker), so the credential file
looks freshly modified exactly when you suspect it.

### Why the message says "authentication" — a framework mislabel, 4 links

1. The framework models quota exhaustion as an `AuthError` subtype (hence
   `is_rate_limited_auth_error()` existing to disambiguate it).
2. `fallback_providers: []` in **both** `~/.hermes/config.yaml` and
   `.hermes-runtime/config.yaml`, and `credential_pool.copilot` is empty →
   `_try_resolve_fallback_provider()` returns `None`, so `gateway/run.py:1834` raises
   `RuntimeError`.
3. That lands in a blanket `except Exception` at **`gateway/run.py:17525`** which
   hard-codes `f"⚠️ Provider authentication failed: {exc}"` regardless of cause.
4. That literal string then re-enters `_gateway_provider_error_reply()`
   (`gateway/run.py:356`), where `_GATEWAY_AUTH_ERROR_RE` is tested **before**
   `_GATEWAY_RATE_LIMIT_RE` — and matches the text step 3 just injected.

Both regexes would have classified the raw error correctly as rate-limiting. Step 3 poisons
the text before the correct classifier ever runs. So **the Slack wording is not evidence
about which failure occurred** — always read the log/`auth.json`, not the chat message.

### Nothing was lost — verify before re-running anything

All five on-demand evals requested that morning completed and posted. Confirmed in
Supabase + `data/`:

| MLS | Address | Balanced | State |
|---|---|---|---|
| 12505264 | 401 Silver King Dr 73 | $78,500 | v2 **approved**, PDF in R2 |
| 12604423 | 2100 Deer Valley Dr 501 | $125,500 | v2 **approved**, PDF in R2 |
| 12600389 | 2650 Deer Valley Dr 202 | $88,700 | v1 posted, awaiting review |
| 12604389 | 1499 Park Avenue 1 | $70,200 | v1 posted, awaiting review |
| 12600530 | 1164 Cabin Way 9 | $36,100 | v1 posted, awaiting review |

All 5 watcher scrapes returned `ok: True` (`data/inbox/mls-command-results.jsonl`). The
`workflow:create-on-demand-eval` errors in the log that *look* like failures took
**0.86–1.14s** — far too fast to have reached the ~34s scrape. They are retries hitting the
duplicate-request guard **after** the eval had already succeeded. Don't re-run an eval on
the strength of those log lines; check `Evaluations` first.

### What actually burned the cap

**Not the underwriting — the Slack conversation around it.** Verified by grepping the whole
tree: *nothing* under `scripts/` makes an LLM call (no provider SDK, no model host URL, no
model slug). The underwrite chain is deterministic TypeScript, and
`UNDERWRITE_WEB_RESEARCH_ENABLED` scrapes Brave Search HTML rather than calling a model. So
generating all 5 evals cost **zero** tokens.

What cost tokens was the **gateway**: the agent fielding 5 eval requests in chat, then
running 2 full adjustment→approval cycles through Slack threads, each carrying a large
context (one failing call alone: `msgs=54 tokens=~53,718`). That is what a `plus` plan's
5-hour window does not cover. Practical read: **the bot's analytical work is free; its
conversational work is what you pay for.** Secondary waste, now fixed or worth fixing:

- **PDF tooling thrash (fixed).** Every PDF verification cycled `pdftotext` → `uv` →
  `python3 -c "from pypdf import ..."` → `pymupdf`, all absent, tripping
  `same_tool_failure_warning; count=3` before reaching the documented temp-venv fallback.
  **Fixed 2026-10-12:** `pypdf` 6.20.1 installed into `~/.hermes/hermes-agent/venv`, and
  both `SKILL.md` and `references/pdf-artifact-verification.md` rewritten to give the
  direct one-liner first and to name the three extractors that do *not* exist here.
  Verified against `data/pdfs/2100-Deer-Valley-Drive-501.pdf`.
  - Why the venv is the right place: `start-gateway.sh` prepends
    `~/.hermes/hermes-agent/venv/bin` to `PATH`, confirmed on the live process
    (`ps eww <pid>`), so the agent's terminal `python3` **is** the 3.11 venv. Note your own
    interactive shell's `python3` is system 3.9.6 — testing there gives a false negative.
- **Background self-improvement reviews.** 2 passes today, 3 wasted `skill_manage`
  "Refusing background curator patch" round-trips. Each runs a full extra model pass on the
  **main** model — `auxiliary.background_review` is unset, so there is no cheaper routing
  (and no second credential to route to). Triggers:
  `skills.creation_nudge_interval: 15` tool-iterations and `memory.nudge_interval: 10`
  turns. Raise both to cut this; minor contributor, not the main cause.
- **`tool_loop_guardrails.hard_stop_enabled` (changed to `true` 2026-10-12).** It was
  `false`, so guardrails only *warned*: the `hard_stop_after` thresholds
  (`exact_failure: 5`, `same_tool_failure: 8`) were defined but could never fire, letting a
  thrashing loop run unbounded. Now enabled in `~/.hermes/config.yaml` (backup:
  `config.yaml.bak.20261012-preoutage`). **Takes effect on the next gateway start**, since
  the start script regenerates the runtime copy. This is the single best guard against a
  runaway loop eating a quota window.
- One `search_files` for `scripts/mls-command-bridge.ts`, which **exists nowhere** in the
  repo — it comes from the carried `state.db` memory, not any file. Cheap one-off.

### There is NO fallback LLM credential on this box

Checked `.env`, `.hermes.env`, `~/.hermes/.env`: the only model credential anywhere is the
Codex OAuth in `~/.hermes/auth.json`. So `fallback_providers` **cannot** be populated
without adding a new key. Until one exists, a quota cap is a hard outage with no graceful
degradation — options are wait for the window, raise the plan tier, or add a second
provider credential.

### `.hermes.env` Slack channel IDs were placeholders (found, then fixed)

The gateway restart surfaced `chat.postMessage → channel_not_found`, and the cause is a
literal unreplaced placeholder:

```
.hermes.env :  SLACK_HOME_CHANNEL=C1234567890      <- placeholder, no such channel
.hermes.env :  SLACK_CHANNEL_ID=C1234567890        <- placeholder
.env        :  SLACK_CHANNEL_ID=C0AR6BHQ9M1        <- the real channel
```

This has been latent for months and is easy to miss because **the visible path works**:
eval posting goes through `scripts/slack.ts`, which reads `.env` and gets the correct
`C0AR6BHQ9M1`. Only the gateway's *own* direct posts (startup/shutdown notices, gateway-
originated alerts) read `.hermes.env`, hit the placeholder, and fail silently. This is the
`channel_not_found` watch item from the migration notes — now explained rather than just
observed.

**FIXED 2026-10-12.** Both values in `.hermes.env` now read `C0AR6BHQ9M1`, matching the
`SLACK_HOME_CHANNEL_NAME=str-evaluations` that was already there and the channel the bot
has always posted evals to. Backup at `.hermes.env.bak.20261012` (gitignored). The gateway
was restarted to pick it up — `start-gateway.sh` rebuilds `.hermes-runtime/.env` from
`.hermes.env` at launch, so **a restart is required; editing the file alone does nothing.**

Verified: `channel_not_found` occurrences after the new process started = **0** (the two in
the log around the restart are the *old* process failing its shutdown notice, both before
the startup banner — a single failed post, logged twice, once as the ERROR line and once
inside the traceback).

**`.hermes.env` is gitignored, so this fix is machine-local** and will not travel to a
re-clone or a second machine. `MIGRATION.md`'s path-fixup list should gain "replace the
placeholder channel IDs" alongside the `/Users/...` rewrites.

**Side effect of the fix, now also handled.** Correcting the channel un-silenced a post the
gateway had always *attempted* and never landed: on every restart it sends
`⚠️ Gateway shutting down — Your current task will be interrupted.` to the home channel.
Nothing is posted on startup (verified: zero new messages), so the cost was one message per
bounce. **Suppressed 2026-10-12** via `gateway_restart_notification: false` under the
`slack:` block in `~/.hermes/config.yaml`.

Getting that flag right has two traps:

- **It goes directly under `slack:`, not under a `platforms:` block.** `PlatformConfig.from_dict`
  (`gateway/config.py:460`) checks the platform's own top-level key and its `extra`, and the
  code comment says as much. Default is `True` (`gateway/config.py:414`). Verify placement
  without guessing by running the framework's own loader:
  ```
  python -c "import sys;sys.path.insert(0,'.');from gateway.config import load_gateway_config,Platform; \
  print(load_gateway_config().platforms[Platform.SLACK].gateway_restart_notification)"
  ```
  from `~/.hermes/hermes-agent` — it printed `False` for slack and `True` for discord as a
  control.
- **The flag is read by the process doing the shutting down,** so the first restart after
  setting it *still posts* (that process started without it). It takes two restarts to
  confirm; verified here — restart 1 posted the notice, restart 2 posted nothing.

Like `.hermes.env`, `~/.hermes/config.yaml` lives outside the repo, so this is machine-local
too. Backup: `~/.hermes/config.yaml.bak.20261012-restart-notice`.

Incidental discovery: **`C0AR6BHQ9M1` is a private channel.** `conversations.info` on it
returns `missing_scope` while `conversations.history` works — because history needs
`groups:history` (granted) and info needs `groups:read` (not granted). That is the same
missing scope behind the `users.conversations` channel-directory warning that loops in the
log, and it is on the pending-scopes list above.

### Correction to the 2026-09-11 entry — `Session is closed` is NOT a health signal

The 09-11 section below says `Session is closed` "does not exist in this build and returns
0" and recommends a climbing `Socket Mode unhealthy` count as the gateway health signal.
**That is now wrong.** As of this session `~/Library/Logs/longitude-pre-bot/str-bot-gateway.log` contains **721,686**
occurrences of `Session is closed` — it *is* the log, ~198 MB of it — from a dead secondary
aiohttp session retrying with **no backoff** since roughly the Sep 30 restart. Slack events
flow fine throughout (all 5 evals posted), so it is pure noise and useless as a health
signal. Two consequences:

- Don't use it to judge gateway health, and don't treat its absence/presence as evidence.
- The log is ~99.9% this one repeated traceback, which makes grep-based diagnosis slow.
  Filter it out first: `grep -vE "Session is closed|^Traceback|^  File |^    "`.
  **Beware of `awk`-accumulating the whole file** — a 190 MB buffer will hang. Find the
  newest launch with `grep -b "Starting gateway with" … | tail -1` and `tail -c +OFFSET`.
  Lines written from 2026-10-12 onward are timestamped (see the stamper item below), so
  ordering no longer has to be inferred from byte position.

**Cleared by the 2026-10-12 gateway restart.** The loop lived in the old process's dead
`aiohttp` session, so bouncing the gateway ended it: **zero** occurrences after the new
process came up (the last 6 belong to the old one shutting down), and log growth dropped
from roughly 16 MB/day of pure spam to ~8 KB/min of ordinary output. So the fix for this is
simply *restart the gateway* — but it will recur whenever that session dies again, since
nothing adds backoff to the reconnect. Still open: rotate/truncate the 198 MB
`~/Library/Logs/longitude-pre-bot/str-bot-gateway.log` (it is append-mode, so the old bulk is still there), and add
backoff so a future occurrence can't run away.

This is what motivated building the "unanswered `app_mention`" alert this session — it was
the only proposed signal that would have survived all of 08-10, 09-11, and today. Built; see
"Gateway liveness alert" below.

### Gateway liveness alert — BUILT this session

`scripts/app-mention-alert.ts` + `app-mention-alert-lib.ts` (+ 25 tests), running every 5
minutes under `com.longitude.pre-bot.mention-alert`. Architecture and the design
constraints are in `ANCHOR.md` → "Scheduled job: the gateway liveness alert". Operational
notes:

- **Installed and verified** under launchd on the Mini (clean exit 0, correct output with
  the plist's minimal PATH/HOME), and a real alert was posted and confirmed end to end.
- **Alert recipient is `U053T09V88P` (Erik)**, set as `APP_MENTION_ALERT_USER_ID` in `.env`.
  **Do not copy `.hermes.env`'s `SLACK_ALERT_USER_ID` (`U05BJ31F72Q`) — that is Cameron, not
  the operator.** The first version did exactly that and pinged the wrong person.
  `SLACK_ALLOWED_USERS=U07UQ0YUTQQ` in `.hermes.env` is a third, different ID and is also
  not the operator (and is inert anyway, since `SLACK_ALLOW_ALL_USERS=true`). None of these
  can be resolved to names from the bot: `users.info` and `users.lookupByEmail` both return
  `missing_scope` (no `users:read` / `users:read.email`). If you need to identify a user ID,
  the practical route is message activity in the channel — or add the scope.
- **Two checks, because today proved one is not enough.** An unanswered-mention check alone
  would **not** have caught 2026-10-12: the bot replied to the 12:47 mention 2 seconds
  later with the provider error. Hence the second check on provider-error reply text, which
  also re-states the "check quota before re-authenticating" rule in the alert itself.
- **A bug worth remembering, found by testing against live data.** The first version sized
  thread discovery to the mention window, and found nothing — because
  `conversations.history` returns only top-level messages, and the real error sat in a
  thread whose parent was outside the window. Adjustments and approvals almost always land
  in threads parented days earlier, so that version would have been blind to the normal
  case. Fixed by decoupling discovery (14 days) from judging (3 hours), gated on
  `latest_reply` so cost stays flat. **If you touch the windows, keep that split.**
- Tests cover both failure paths synthetically because the live channel had **zero**
  unanswered mentions across 10 days — the happy path gave nothing to verify against.
- `scripts/slack.ts` gained an exported `slackApi` (and `auth.test` / `chat.getPermalink`
  in `FORM_METHODS`) so this script reaches methods with no wrapper without duplicating the
  transport.
- **Self-trigger loop — the bug that live posting exposed.** An alert quotes the offending
  text verbatim and is posted by the bot's own token, so the provider-error check matched
  the alert it had just posted, alerted about *that*, and looped — once per scheduled run,
  forever. Caught on the second real post (`errored` climbed 1 → 2). Fixed with two layers:
  `isOwnAlert()` recognizes the alert headers (now defined once in `alertHeader` so detector
  and formatter cannot drift), and the runner records each alert's own ts into dedup state
  so even a reworded header cannot restart it. Own-alerts also no longer count as
  *answering* a mention. Pinned by 5 regression tests. **Any new check that reads bot
  messages must exclude this monitor's own output.**
- **To force a real alert, the state file must EXIST but be empty.** Deleting it triggers
  the first-run seed path, which alerts on nothing:
  ```bash
  echo '{"updatedAt":"1970-01-01T00:00:00.000Z","alertedMentions":[],"alertedErrors":[]}' \
    > data/inbox/app-mention-alert-state.json
  npm run mention-alert          # posts for real if anything is in the window
  ```
- Verified end to end on 2026-10-12: one alert posted, correct recipient, and the two
  following runs stayed silent. `chat.delete` works on the bot's own messages, which is how
  the test posts were cleaned up.

### Open-house tracker — first write-up (shipped 2026-09-30, never documented)

`054919a` shipped the weekly open-house tracker with no doc entry, so this is the first
record of it. Architecture now lives in `ANCHOR.md` → "Third scheduled job". Intent, in the
owner's words: *find the properties with open houses next Wednesday, drop them into a Google
sheet, then run another check the night before.* What's built matches that, with the second
pass split as Tue 15:00 (build) + Wed 08:00 (catch late entries + overnight PRE links).

**Verified run history** (from the `data/open-house/<date>.json` ledgers — the authoritative
record, and the first place to look when a cycle looks wrong):

| Cycle | Run | Mode | Entries | Rows added | Evals started | Failed | Duration |
|---|---|---|---|---|---|---|---|
| 2026-09-30 | Wed 11:16 (manual, launch day) | create | 67 | 67 | 9 | 0 | 9m00s |
| 2026-10-07 | Tue 10-06 15:00 (scheduled) | create | 33 | 33 | 3 | 0 | 5m09s |
| 2026-10-07 | Wed 10-07 08:00 (scheduled) | update | 39 | 6 | 1 | 0 | 1m54s |

The 2026-10-07 cycle is the **first fully scheduled one and it worked end to end** — both
launchd triggers fired on time, and the Wednesday run justified its own existence by picking
up 6 tours entered after Tuesday afternoon. Zero eval failures across all three runs.
Sheets: `2026.09.30 - Open House Tracker`, `2026.10.07 - Open House Tracker`.

**It costs no model quota.** Each STR-eligible listing without an eval triggers a full
`create-on-demand-eval-manual.ts` underwrite, run sequentially, default cap **20 per run**
(the 2026-09-30 run did 9 back-to-back in 9 minutes). Those underwrites are deterministic
TypeScript — zero tokens — so even a heavy Tuesday cannot exhaust the Codex window on its
own. Its real costs are watcher browser time, the FlexMLS report reads, and
AirDNA/PriceLabs/Brave fetches. `--max-evals <n>` / `--no-evals` are throttles for *those*,
not for quota.

The indirect link worth knowing: every eval it starts posts a 📅 review thread, and working
those threads (adjustments, approvals) **is** gateway conversation and does spend quota. So
a 9-eval Tuesday doesn't cost tokens to produce, but it queues up a lot of reviewing that
will. Budget the review session, not the tracker run.

Smaller notes:
- The `open-house-tracker.ts` docstring refers to plists plural
  (`com.longitude.pre-bot.open-house-*.plist`); there is actually **one** plist with two
  `StartCalendarInterval` entries.
- `~/Library/Logs/longitude-pre-bot/str-open-house.log` did not exist as of this session even though runs have happened
  — launchd only creates it on a run it owns, so don't read its absence as "never ran". The
  ledgers in `data/open-house/` are the reliable history.
- Idempotency protects manual edits: `planSheetMerge` only touches cells that are blank,
  hold a known placeholder, or still hold exactly what the bot last wrote. Safe to re-run.

### Pipeline stall alert — BUILT this session

`scripts/pipeline-alert.ts` + `pipeline-alert-lib.ts` (+ 27 tests), every 15 min under
`com.longitude.pre-bot.pipeline-alert`. Architecture in `ANCHOR.md` → "Scheduled job: the
pipeline stall alert". Installed, seeded, and verified running clean under launchd.

**One design departure from this file's original sketch.** The note below proposed putting
this inside `processReviewQueue()` ("the watcher already parses `actionCounts`, so this is a
few lines there"). It is a separate process instead, because **the watcher is the thing that
can stall** — code inside it cannot report its own silence, and a dead watcher is precisely
the 2026-08-10 case. The cost is re-reading `mls-watch-state.json` instead of having the
values in hand; the benefit is that a hung or dead watcher still gets caught.

**The trap that would have made this alert worse than useless.** The obvious signal is
`lastQueueRun.failed`, which the HANDOFF note pointed at. That field is
`survivors.length` — items written back to the queue — which is normal holds **plus** real
failures. Today it reads `62` with all 62 being healthy `hold_missing_str_approval` items
waiting on STR data, and those legitimately sit in the queue indefinitely. Alerting on it
would have fired every 15 minutes forever and been muted within a day.

The fix is `deriveFailures()`, taking the larger of two independent derivations:
- explicit failure action names (`failed`, `skipped_listing_write_failed`), and
- `survivors − holds` — which *is* the failure count, since an item is only re-queued
  because it is held or because it failed. This survives a failure action being renamed.

Verified against the real state file: 62 survivors, 62 holds, **0 failures** → healthy.

**Checks and the incident each comes from:**

| Check | Targets |
|---|---|
| `queue-failures` | 2026-08-10 — ready listings failing their write and re-queueing |
| `hot-sheet-empty` | 2026-09-10 — `loggedIn=true` while parked on the SSO login page |
| `heartbeat-stale` | a watcher that stopped cycling at all |
| `logged-out`, `two-factor-active` | credential / 2FA gates blocking the scrape |
| `queue-run-error`, `watch-state-missing` | processor returned not-ok; state file gone |

**Things to preserve if you touch it:**
- **Staleness is window-aware** — measured from `max(state.updatedAt, today's 07:00 MT)`.
  Without that, every morning at 07:05 looks like a 12-hour stall. There is a test for it.
- **Persistence checks need ≥3 consecutive samples**, so one odd reading cannot alert. The
  alert keeps its own sample ring (24h) in `data/inbox/pipeline-alert-state.json`.
- **Findings re-alert on a 6h cooldown**, not once — a four-day stall must keep nagging.
  This differs deliberately from the liveness alert's alert-once behavior.
- **Test with `--state-file` / `--alert-state-file`**, never by editing the live watcher
  state: the watcher rewrites it every cycle and `create-zillow-eval.ts` reads it to decide
  whether the watcher is up.
- **Keep `--dry-run` on while testing.** I dropped it once during this session and posted a
  real alert about 15 fictional failures into `#str-evaluations`; it was deleted via
  `chat.delete`, but the near-miss is the reason the fixture flags exist.

### Docs were stale going in (the thing that cost the most time)

`054919a` (2026-09-30) — the open-house tracker, plus edits to `watch-mls.ts`,
`create-on-demand-eval-manual.ts`, and `mls-control.ts` — updated **no** docs at all, so
HANDOFF/ANCHOR stopped at 2026-09-14 while the running system was 2.5 weeks ahead. Also
noted: `scripts/workflows/create-on-demand-eval-manual.ts` is referenced by `SKILL.md`
(lines 136, 236, 554) but is wired into **no** `package.json` script — it is invoked only as
a bare `npx tsx` path. Worth a `workflow:` alias so it is discoverable like the others.

---

## 2026-09-11 — gateway outage: silent model rejection + dropped Slack events

> Written 2026-09-14 from the 09-11 session. Two *independent* faults hit the gateway on
> the same day, and they look identical from Slack (the bot goes quiet). Both are fixed;
> the diagnosis took hours mostly because of the logging gotchas in "How to read this log"
> below. Read that part first next time.

**Symptom both times:** mention the bot in a thread, get nothing back — no reply, no
`Working` progress line, no error in-thread. The MLS watcher kept posting new listings
normally throughout, because `handle-new-eval.ts` underwrites with no LLM. **That split
(watcher fine / conversation dead) is the tell for a gateway-side fault**, same as the
2026-08-10 and 2026-09-10 incidents.

### Fault 1 (morning) — Codex silently black-holing `gpt-5.5`

A *second* model failure mode, distinct from 2026-09-10's loud one. Yesterday's was
`HTTP 400 "model is not supported"`. This one accepts the connection and then returns
nothing at all:

```
WARNING agent.chat_completion_helpers: Non-streaming API call stale for 1039s (threshold 600s). model=gpt-5.5 context=~48,164 tokens. Killing connection.
WARNING agent.chat_completion_helpers: Codex stream produced no SSE events for 138s after first byte (threshold 60s, model=gpt-5.5)
... Codex backend appears to be silently rejecting 'gpt-5.5' ... known backend-side pattern
    that has affected ChatGPT Plus accounts intermittently.
```

**Live discovery does not catch this.** The discovery one-liner (2026-09-10 section) still
reported `gpt-5.5 | api: True | vis: list` while every request to it was being dropped.
So "always pick from live discovery" is necessary but **not sufficient** — discovery proves
a slug is *offered*, not that it *answers*.

- **Tell:** `stale for NNNs` / `no SSE events` in the log, with **no** HTTP status.
- **Do NOT follow the error's own advice.** It suggests "try `gpt-5.4`" — that is the exact
  slug that returns HTTP 400 on this account (see 2026-09-10). Wrong for us.
- **Fix applied:** `model.default` → **`gpt-6-astra`** (top of the account's priority list,
  nominated in ANCHOR.md as the next upgrade). Verified: 66s approve→PDF immediately after.

`streaming.enabled: false` in config is **why this was so silent** — with streaming off the
gateway waits for a complete response, so a dead backend costs the full ~17 min timeout
before anything is logged. With streaming on, the `no SSE events` check would surface the
same failure in ~60s. Worth considering; not changed.

**Model config lives in two files and they agreed:** `~/.hermes/config.yaml` *and*
`<repo>/.hermes-runtime/config.yaml` (the "Runtime config file" named in the startup
banner) both hold `model.default`. Editing only the former worked, but check both if a
model change ever appears not to take.

### Fault 2 (afternoon) — Slack Socket Mode dropping events

After the model fix the bot worked 12:00–12:03, then went silent again at 13:33. This was
**not** the model: zero `gpt-6-astra` errors, config correct, single healthy process.

**Slack events were being dropped outright.** The 13:33 adjustment got no reply and left no
log line at all; the *identical text* re-sent after a kickstart was answered in **24s**.
Same gateway, same model, same thread — only a fresh socket differed.

```
WARNING hermes_plugins.slack_platform.adapter: [Slack] Socket Mode unhealthy (transport disconnected); reconnecting
```

4 of these since the 11:57 restart, the most recent being the last line in the log. A
reconnect that fails to re-subscribe silently loses `app_mention` events. **Fix: kickstart
the gateway.** No durable fix yet — see Outstanding.

### ⚠️ How to read this log (three traps that cost hours)

1. **`grep -c 'Session is closed'` is WRONG for this build.** It returns `0` while the
   socket is actively cycling. The 2026-08-10 section and the 2026-07-06 runbook both
   document that string; it gave a false all-clear on 09-11. **The real string is
   `Socket Mode unhealthy`.** Sample it twice 30s apart as before.
2. **The log records only warnings and errors — successful turns write NOTHING.** A
   working PDF generation leaves no trace. So *absence of `tool_executor` / `conversation_loop`
   lines is not evidence that nothing ran.* Several wrong conclusions on 09-11 came from
   exactly this.
3. **The log has no timestamps**, so ordering must be inferred from position in the file.
   Combined with (2) this makes "what happened when" nearly unanswerable. Adding timestamps
   is the highest-value fix on the Outstanding list.

Also: `grep` patterns matching `app_mention` will match the **`missing_scope` spam** (the
scope string literally contains `app_mentions:read`), which floods `tail`. Always filter:

```bash
grep -vE "missing_scope|channel_directory|server responded" ~/Library/Logs/longitude-pre-bot/str-bot-gateway.log | tail -40
```

That `missing_scope: groups:read` line repeats every few seconds forever — a channel-directory
retry against a call the bot token can never satisfy. Harmless but it drowns the log.

### Response-latency baseline (measured across all 356 channel threads)

Useful for judging "is it slow or is it dead" — **it is never slow, it either answers in
seconds or not at all**:

| month | n | median first reply | approve→PDF median |
|---|---|---|---|
| 2026-06 | 351 | 18.5s | 21.1s |
| 2026-07 | 99 | 16.1s | 19.0s |
| 2026-08 | 178 | 13.1s | 15.9s |
| 2026-09 | 19 | 3.2s | 16.9s |

A stalled gateway should be suspected after ~60s of silence, not tolerated for minutes.

### Session auto-reset ate an approval

The 09-11 thread had been idle since 07-06, so `session_reset` (`mode: both`,
`idle_minutes: 1440`) fired and posted the "Session automatically reset" notice. The notice
itself is cosmetic — the message is still processed (`gateway/run.py` ~6192-6250 prepends a
`[System note: …expired…]` and dispatches normally). **But the reset cleared the thread
context**, so the agent had to re-read everything (4.5 min instead of ~15s), and a queued
`evaluate <link>` request from the same window was serviced *after* the user's `approve`,
re-posting the review and flipping the row back to `posted` — **discarding the approval**.

`idle_minutes: 1440` is tuned for chat, not for a review queue where threads legitimately
sit for weeks awaiting approval. Raising it (or setting `session_reset.notify: false`) is on
the Outstanding list, **not yet done**.

### ⚠️ OPEN BUG — approve resolved to the wrong version (`V2` instead of `V3`)

On MLS **12603066** (6542 Purple Poppy Lane) the approve path flipped the **superseded**
row instead of the current one. Current live state, **left as-is pending a decision**:

```
V1  posted    med=130,000  pdf: ''
V2  approved  med= 82,500  pdf: '2026/07/06/6542-purple-poppy-lane-park-city-ut-84098.pdf'   <- WRONG ROW
V3  posted    med= 78,500  pdf: ''                                                            <- the real eval
```

The **PDF itself is correct** ($106,000 / $78,500 / $58,900 — verified by rendering it).
The render reads `data/eval-<mls>.json` via `loadEvalData()`, independent of which row is
resolved, so only the row bookkeeping is wrong. Proof the wrong row was used: the R2 key is
under a `2026/07/06/` prefix, and `r2KeyForEval` builds that from `row["Created At"]` —
only V2 has a July date.

Unexplained: `pickLatestEvaluation` (`lib.ts:307`) sorts by `Version` descending and V3's
`Slack Timestamp` matches the thread, so `resolveEvaluationByThread` should have returned V3.
**This will recur on any multi-version eval.** The adjustment path is fine — a same-day
adjustment on MLS 12604162 versioned correctly (V2 `pending_review`, latest).

Consequence if left: the PRE site reads `pdf_path` off V2 (whose numbers don't match the
document), and V3's empty `pdf_path` reads as "needs regeneration" per the R2 contract.

**Proposed fix (NOT applied, awaiting go-ahead):** set V3 `Status=approved` +
`PDF Path=2026/07/06/6542-purple-poppy-lane-park-city-ut-84098.pdf`; set V2 back to
`pending_review` with empty `PDF Path`. Reuses the existing R2 object (content is right,
only the date prefix is odd).

### Timeline (2026-09-11, MT)

| time | event |
|---|---|
| 11:06 | adjustment → session auto-reset notice; processed anyway |
| 11:11 | projections updated to $78,500 (V3 written) |
| 11:12–11:22 | three `approved` messages — all silently lost to the `gpt-5.5` black-hole |
| ~11:57 | `model.default` → `gpt-6-astra`, gateway kickstart |
| 12:00 | `approved` → PDF in **66s** (filed against V2, see open bug) |
| 12:03 | photo re-fetch + PDF re-render, worked |
| 13:33 | adjustment — **dropped**, no reply, no log line |
| ~13:57 | kickstart; identical message answered in **24s** |

## Previous status — 2026-09-10 — FlexMLS account switch + stalled-listing outreach (in progress)

Two things happened this session: the **FlexMLS credentials moved from Cameron Brockbank to
Erik**, and a new **stalled-listing agent outreach** batch script was started (paused
mid-build, see below).

### FlexMLS credential switch — DONE, verified on both machines

The bot now authenticates as Erik's own PCBR subscription (member `tech_id`
`20260908211722139028000000`, created 2026-09-08). Erik updated `FLEXMLS_USERNAME` /
`FLEXMLS_PASSWORD` in `.env` on **both** the Mini and this laptop — those two vars are the
only place the credentials live (not `.hermes.env`, not the launchd plists).

**The step that actually mattered: deleting the browser profiles.** A persistent profile
holds a live FlexMLS session, so the watcher kept scanning happily **as Cameron** after the
credential change — correct-looking data under the wrong identity, with no error. The Mini's
`.playwright/flexmls-profile` was deleted and the watcher kickstarted, which forced a real
re-login; it hit the 2FA/trusted-device block, posted the Slack alert, and Erik submitted the
code. **If credentials ever change again, deleting the profiles is mandatory, not optional.**

- 2FA now goes to the number ending **9889** (Cameron's was **8899**) — a useful tell for
  which account a login is actually using.
- `.playwright/flexmls-stalled-profile` (this laptop) is re-established and device-trusted.
- `.playwright/flexmls-on-demand-profile` and `zillow-profile` were NOT touched. The
  on-demand profile is 0B/stale and will need the same treatment on first use.
- Stored `listing_url`s were checked and are **safe**: 1,354 of 1,360 use the canonical
  `flexmls.com/share/<code>/…` form, which is not tied to an agent slug. Only 1 row points
  at a `CameronBrockbank` share link. No link-rot cleanup needed.
- Still unconfirmed: a post-restart `heartbeat loggedIn=true` line in `~/Library/Logs/longitude-pre-bot/str-mls-watch.log`
  on the Mini. Worth a `grep heartbeat ~/Library/Logs/longitude-pre-bot/str-mls-watch.log | tail -3` to close out.

### Gateway model outage — `gpt-5.5` (FIXED, and it will recur)

Mid-session the Slack bot started replying **"The model provider failed after retries"** to
every mention. Initial projections still posted, because `handle-new-eval.ts` underwrites
deterministically from `market-knowledge.md` with no LLM — **only the conversational paths
(adjustments, pasted links) broke.** That split is the tell for a model-layer failure.

The real error, only in `~/Library/Logs/longitude-pre-bot/str-bot-gateway.log`:

```
provider=openai-codex base_url=https://chatgpt.com/backend-api/codex model=gpt-5.4
HTTP 400: {"detail":"The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account."}
```

Not auth — the token was healthy. Three compounding causes:

1. **`LLM_MODEL` in `.hermes.env` is dead config.** It read `openai/codex-5.4-medium` and
   `ANCHOR.md` documented it as the model, but the framework has not read that var since
   March 2026. `~/.hermes/config.yaml` → `model.default` is authoritative, and it held
   `gpt-5.4`. ANCHOR.md has been corrected.
2. **The framework invents model names.** `_FORWARD_COMPAT_TEMPLATE_MODELS` in
   `hermes_cli/codex_models.py` surfaces a *synthetic* newer slug whenever an older
   relative is present, so `gpt-5.4` could be written to config for an account that never
   had it.
3. **No fallback.** OpenRouter and Nous auxiliary providers are both unavailable
   (`payment / credit error`, `no Nous authentication found`), so a main-model failure is
   fatal rather than degraded. Worth fixing if the bot ever needs to survive this alone.

**Fix: pick from live discovery, never from the framework's list.** Run on the gateway host
(stdlib only — system `python3` has no `httpx`; the venv at
`~/.hermes/hermes-agent/venv/bin/python` does):

```bash
python3 -c "
import json, os, urllib.request, urllib.error
d = json.load(open(os.path.expanduser('~/.hermes/auth.json')))
tok = d['credential_pool']['openai-codex'][0]['access_token']
req = urllib.request.Request(
    'https://chatgpt.com/backend-api/codex/models?client_version=1.0.0',
    headers={'Authorization': 'Bearer ' + tok})
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        for m in json.load(r).get('models', []):
            print(' ', m.get('slug'), '| api:', m.get('supported_in_api'), '| vis:', m.get('visibility'))
except urllib.error.HTTPError as e:
    print('HTTP', e.code, e.read()[:300].decode())
"
```

On 2026-09-10 the account returned: `gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra`,
`gpt-5.6-luna`, `gpt-5.5` (plus hidden `gpt-reserve` / `codex-auto-review`, which discovery
filters out). Note **none of the framework's built-in Codex names were available** — the
documented `codex-5.4-medium` and the obvious fallback `gpt-5.3-codex` would both have
failed. Discovery is not optional here.

**Chose `gpt-5.5`**: the only available slug with real entries in
`agent/model_metadata.py` (272k context on the Codex path). The `gpt-5.6-*` and
`gpt-6-astra` slugs are newer than this Hermes build and would fall back to a *guessed*
256k context. `gpt-6-astra` is top of the account's priority list and is the upgrade to try
next, as its own change so a regression is attributable.

```bash
cp ~/.hermes/config.yaml ~/.hermes/config.yaml.bak
sed -i '' 's/^  default: gpt-5.4$/  default: gpt-5.5/' ~/.hermes/config.yaml
launchctl kickstart -k gui/$(id -u)/com.longitude.pre-bot.gateway
```

Verified live: an adjustment ("set balanced revenue to 76500") applied correctly with the
locked spread (103,275 / 57,375). The gateway also auto-raised compaction to 85% for the
272k window — informational, opt out with
`hermes config set compression.codex_gpt55_autoraise false`.

**This will recur.** Slugs rotate, `config.yaml` is static, and the symptom is a bot that
talks but cannot think. First move is always the discovery one-liner above.

### ⚠️ Latent bug found in `scripts/watch-mls.ts` — NOT fixed

`looksLoggedIn()` (~line 727) treats a `pc.flexmls.com` hostname match as proof of a session:

```ts
if (url.includes("pc.flexmls.com") || url.includes("mainmenu") || url.includes("search/")) return true;
```

**The sign-in page is served from that same host**, so this returns `true` while the browser
is sitting on the login form. Downstream steps then fail somewhere far from the cause (seen
live: a "could not find the saved search" error when the page was actually the sign-in form).
The fixed version — check for a sign-in form first, treat it as authoritative false, and only
count real in-app markers (`QuickLaunch`, `Change Search Template`, `Results:`,
`private_dashboard`) — is in `scripts/stalled-outreach.ts` and could be ported. Left alone
here because the scanner was explicitly out of scope this session and is working.

### Stalled-listing outreach batch — script written, blocked on the saved search

New workstream, deliberately narrow: find FlexMLS listings active **60+ days** that are
STR-eligible, and produce a CSV for **manual** HubSpot import. The pitch is "rent it while
it's listed". **No revenue evaluations, no HubSpot code, no changes to the scanner or the
approve handler** — all three were explicit constraints from Erik.

`scripts/stalled-outreach.ts` (new, **uncommitted**, typechecks clean) is the only file:

```bash
npx tsx scripts/stalled-outreach.ts --login-check   # verify credentials, report identity
npx tsx scripts/stalled-outreach.ts --discover      # navigate + dump, write nothing
npx tsx scripts/stalled-outreach.ts                 # the monthly run -> CSV
```

CSV columns: `mls_number, address, city, list_price, dom, agent_name, brokerage, agent_email,
agent_phone, prior_evaluation`. Flow: open the saved search → read the grid → join Supabase by
MLS number for agent email/phone we already hold → pull business cards only for the gaps →
write `data/stalled-outreach-<date>.csv`.

Design decisions worth keeping:

- **Own profile** `.playwright/flexmls-stalled-profile`, so it never contends with the
  always-on watcher (Chromium locks a profile dir; two processes cannot share one).
- **Columns are read by `column_<name>` class, not position**, using the header's
  `data-column-name`. Reordering columns in the FlexMLS display template will not break it.
- **`ensureSignedIn()` is an escalating state machine**, not a one-shot login. The PCR portal
  home renders **no FlexMLS link at all** for Erik's account, so direct navigation to
  `FLEXMLS_OPENID_URL` is tried first and the portal click is a fallback. Retrying the portal
  click is a livelock — it was one, for 8 iterations.
- **Never declare a named function expression inside `page.evaluate()`.** tsx/esbuild compiles
  `const clean = (v) => …` into a call to its `__name` helper, which does not exist in the
  page: `ReferenceError: __name is not defined`. Inline the logic instead.
- `watch-mls.ts` exports nothing (it is a process, not a module), so login/surface helpers are
  adapted copies. Same precedent as `normalizeNightlyRentalAllowed`, already duplicated in
  `underwrite.ts` and `process-mls-review-queue.ts`.

**BLOCKED / next step:** saved searches are per-user, so the "Stalled STR" search built under
Cameron's login **did not carry over** and must be rebuilt under Erik's account (the dashboard
Saved Searches gadget currently reads "No results for your criteria"). Erik paused here.

When rebuilding it:

1. Criteria: Status **Active**, **Nightly Rental Allowed = Yes**, our areas. The DOM ≥ 60
   filter is optional — the script can cut in code — but Status and Nightly Rental Allowed
   must be in the search.
2. **Add a DOM column to the display template.** Erik's account has `cdom_enabled = true`,
   `adom_enabled = false`. The first build had neither DOM nor CDOM, which forces the script
   onto its weaker fallback (Supabase `listing_date`, which only covers listings the watcher
   has already seen).
3. Name it exactly `Stalled STR`, confirm it appears in the dashboard gadget, then run
   `--discover`.

**Unresolved from the first discovery run** (9/4, under Cameron's account): the search
reported **446 matches** but only **100 rows** rendered — the grid lazy-loads via a
`#morelistingsbot` sentinel. A patient scroll/`Load More` loop with a match-count cross-check
was written but has **never been exercised against a real multi-page grid**. 446 was also far
above the ~242 Supabase estimate, consistent with the DOM filter not being on the search.

## Previous status — 2026-08-10 — recovered from a 4-day silent stall

> **Related:** the `looksLoggedIn` fix in the 2026-09-10 section above is a third instance
> of the pattern this section describes — a service reporting health while doing no work.
> The watcher logged `heartbeat loggedIn=true` with `hotSheet=0 parsed=0/0` while parked on
> the SSO login page. Worth assuming there are more: a signal that only ever means "the
> process is alive" is not a health check.

The bot had been queuing listings without evaluating or posting them since **Aug 6**.
Two *independent* failures, neither of which crashed anything — both services stayed
"running" the whole time, so launchd's `KeepAlive` never noticed and nothing alerted.
Both are fixed and the backlog is drained.

### Failure 1 — Supabase 1000-row cap silently truncated every read (the queue backup)

`readTable()` issued a bare `select("*")`. PostgREST caps a single response at **1000
rows**, so once a table crossed that line the extra rows came back missing — which is
indistinguishable from "row doesn't exist" to any caller building a lookup from it.

The cascade:

1. `listings` crossed 1000 rows on **Aug 6 16:13 MDT** (that very batch took it 1001→1017).
2. MLS **12603612** landed at row #1014 → invisible to the dedupe in `existingMlsState()`.
3. It's a `hold_missing_str_approval` item, so it **never leaves the queue** — it got
   re-added to the listings insert batch every single cycle.
4. `insertRows()` is one atomic multi-row insert, so that one duplicate PK aborted the
   **entire** batch; the catch then marked *every* pending post failed and re-queued them.

Net: 15 STR-approved listings stuck, nothing posted for 4 days, queue growing every cycle.

**Fixed in `1c97971`** — `readTable()` pages with `.range()` until a short page comes back,
ordered by each table's PK so page boundaries stay stable. Two tables were truncating far
worse than `listings`:

| Table | True rows | Was returning |
|---|---|---|
| Comparables | 2390 | 1000 |
| Monthly Projections | 9660 | 1000 |

⚠️ **Anything that read comps or monthly projections through `readSheet` before Aug 10 was
working off a partial slice** — including the "read past Adjustments to learn from prior
feedback" step. Worth a look if past projections seem off.

**Hardened in `0969552`** — pagination removed the trigger, but not the fragility:
- Listing writes now use `upsertSheetRows()` (new `upsertRows()` in `supabase.ts`, keyed on
  the sheet PK) so a legitimately-present row can't reject its whole batch.
- The write phase no longer batches across listings. Each ready listing carries its own
  listing row + evaluation and writes them inside the same per-listing `try/catch` that
  already wrapped the Slack post, so **one bad listing re-queues itself and nothing else**.

### Failure 2 — gateway Slack socket died and never recovered

Separately, the gateway's socket-mode connection dropped on **Aug 5 ~10:05 MDT** and spun
in an unrecoverable retry loop (`RuntimeError: Session is closed`, underlying `aiohttp`
connector permanently closed) — **43k+** retries, no reconnect, process never exited.

Outbound posting kept working through Aug 6 because `scripts/slack.ts` uses the Web API
directly. Only **inbound** was dead: thread replies, adjustments, and approvals were
silently dropped for 5 days.

Fixed by `launchctl kickstart -k gui/501/com.longitude.pre-bot.gateway`. It pruned a pile
of stale sessions from the crashed instance and reconnected; retry count then held flat.

**No code fix for this one — if the socket dies again, the symptom is identical and the
remedy is the same kickstart.** A real liveness check (below) is the missing piece.

### ⚠️ The documented health check is misleading

`.hermes-runtime/gateway_state.json` read `"state": "connected"` the entire time the
gateway was deaf. Worse, the file is **useless as a liveness check in either direction**:
it is written only when the connection state *changes*, so `updated_at` being old is the
normal condition for a healthy long-running gateway. (Verified after the fix: gateway
connected and working, `updated_at` unchanged 22 minutes later.)

The signal that actually distinguishes the two states is the reconnect loop in the log:

```bash
# sample twice — a climbing count means the socket is dead and needs a kickstart
grep -c 'Session is closed' ~/Library/Logs/longitude-pre-bot/str-bot-gateway.log; sleep 30; grep -c 'Session is closed' ~/Library/Logs/longitude-pre-bot/str-bot-gateway.log
```

> ⚠️ **2026-09-11: `Session is closed` no longer appears in this build.** It returns `0`
> while the socket is actively cycling — it gave a false all-clear during the 09-11 outage.
> The current string is **`Socket Mode unhealthy`**; see the 2026-09-11 section.

Same trap on the pipeline side: the watcher logs `queue processor { ok: true, ... }` even
when every listing inside failed. **`ok: true` refers to the run, not the listings** — read
`actionCounts` for `failed`.

### Recovery + current state

Ran `process-mls-review-queue.ts` by hand (watcher was idle outside its 7:00–19:00 MT scan
window, so no double-post risk): **15 evaluations posted, 0 failures.** Listings 1017→1032,
Evaluations 805→820. Queue is down to **4 legitimate `hold_missing_str_approval` items**
(12603149, 12603193, 12603345, 12603612) — all held on an empty nightly-rental field, which
is correct behavior, not a failure.

Both services were restarted. The **watcher restart mattered**: it calls
`readSheet("Evaluations")` in its long-lived process, so it was still holding the pre-fix
`readTable` in memory. `evaluations` is at 820 — under the cap today, but it would have hit
the identical stall in a few weeks. **Any change to `scripts/supabase.ts` or
`scripts/sheets.ts` needs a watcher restart**, which `deploy-pull.sh` does not currently
infer (it only watches `watch-mls.ts` / `browser-runtime.ts`).

### Not done / known rough edges

- **Per-listing isolation has not been exercised under a real failure.** Staging one would
  have posted fake evaluations to the live Slack channel. It's structurally sound and
  typechecked, but the next genuine failure is its first live test.
- **`writeEvaluationVersionsBatch` isn't transactional** — three sequential inserts
  (Evaluations → Monthly Projections → Comparables). A failure between them re-queues the
  listing, which regenerates the evaluation with a fresh UUID next cycle and orphans the
  partial rows. Rare, and far better than the old behavior, but not clean.
- **Nothing alerts on a stalled pipeline.** Both failures were invisible until someone
  looked. A check on "listings posted in the last 24h" plus a fresh-`updated_at` assertion
  would have caught both within an hour.

## Previous status — 2026-07-24 — HubSpot agent tasks, Phase 2 (wired into approve)

The HubSpot integration now runs **automatically on the Slack "approve" path**, and the
email copy has **moved out of the bot into a HubSpot Sales Template**. On approve the bot
only: (1) upserts the listing agent as a HubSpot contact, (2) stamps tracking properties
that feed the template's personalization tokens, (3) creates a short reminder task, and
(4) writes the HubSpot ids back to Supabase. It no longer renders any email HTML.

### ⚠️ MANUAL STEP remaining before this is live on the Mini

1. ✅ **DONE — migration run.** `sql/2026-07-24-hubspot-writeback-columns.sql` has been
   applied in Supabase (adds `hubspot_contact_id`, `hubspot_task_id`,
   `hubspot_task_created_at` to `evaluations`). Idempotency + write-back verified live.
2. **Add `HUBSPOT_PRIVATE_APP_TOKEN`** to the **Mini's** `.env` (it's only in this
   laptop's `.env` today). The module lazy-loads `.env`, so no gateway restart needed —
   but without the token every approve posts "⚠️ HubSpot task not created". Add it before
   (or alongside) running `deploy-pull.sh` on the Mini.

Then deploy as usual: commit → push → `./scripts/deploy-pull.sh` on the Mini. The approve
handler is under `scripts/workflows/**`, so **no service restart** is required (each
approve is a fresh `tsx` subprocess).

### Behavior on approve (all best-effort, never blocks the approval/PDF)

Runs LAST in `approve-eval.ts`, after PDF + R2 + status flip + thread context. Operates on
the exact resolved `Eval ID` (no version ambiguity — note **197/424 MLS#s have multiple
eval rows** from re-evals). Idempotent on that row's `hubspot_task_id`.

- **wrong-source** (`listing_source != new_listing`, i.e. manual/on-demand PREs) → skip,
  silent.
- **already-exists** (row has `hubspot_task_id`) → skip, silent.
- **no-agent-email** → skip + posts `⚠️ No HubSpot task — <reason>` (actionable; most
  listings lack agent email — watcher only captures it via the business-card popup).
- **error / write-back-failed** → posts a ⚠️ note; approval still succeeds.

### Shared function (one code path)

`createAgentTaskForListing({ evalId? | mlsNumber?, dryRun?, force? })` in
`scripts/hubspot-agent-task.ts` is called by **both** the by-hand CLI and the approve
handler, so they run identical code. Returns `{ ok, skipped?, reason?, agentStatus,
contactId, taskId, taskUrl, contactCreated, writeBackFailed }`.

```bash
npx tsx scripts/hubspot-agent-task.ts --mls 12603349 --dry-run   # resolve, write nothing
npx tsx scripts/hubspot-agent-task.ts --eval-id <uuid>           # by hand, for real
# --force bypasses the source/status guards (testing only)
```

### Agent status flag (which template to use)

Contact match by exact primary email decides `agent_status`: **EXISTING** if found, **NEW**
if the bot created it. Reflected on the task so Erik picks the right template:
- Subject: `Send revenue evaluation email — <address> · <NEW|EXISTING> agent`
- Body names the template: `New Listing PRE Delivery (New contact)` /
  `… (Existing contact)`.

### Property / field mapping (verified live)

Contact upsert (match `lower(email)`):
- *create-only:* `firstname`/`lastname` (first+last token, middle dropped), `email`,
  `phone`, `company` = brokerage, `lifecyclestage="lead"`, `agent_source="PRE Bot"`.
- *always set:* `last_evaluated_property` = `"<street>, <city>"` · `last_evaluation_url`
  = `preSitePropertyUrl()` · `last_evaluation_revenue_range` = `low_rev→high_rev`
  (`"$54,400 to $97,900"`) · `last_evaluation_sent_date` = today ·
  `evaluations_sent_count` = prior+1.

Task props: `hs_task_status=NOT_STARTED`, `hs_task_type=EMAIL`, `hs_task_priority=HIGH`,
`hubspot_owner_id=80608210`, `hs_timestamp`=now ms, associated to the contact (typeId
**204**).

Supabase write-back (`evaluations` by `eval_id`): `hubspot_contact_id`, `hubspot_task_id`,
`hubspot_task_created_at`.

### Files

- `scripts/hubspot.ts` — CRM v3 client (unchanged from Phase 1): `findContactByEmail` /
  `createContact` / `updateContact` / `createTask` (assoc typeId 204) / `taskUrl` /
  `contactUrl`. Portal 242965527, host **na2**.
- `scripts/hubspot-task-template.ts` — **now just the task subject + body** keyed on
  agent status. The old HTML email builder was removed (copy lives in HubSpot now).
- `scripts/hubspot-agent-task.ts` — the shared `createAgentTaskForListing()` + a thin CLI
  wrapper. Lazy-loads `.env`.
- `scripts/workflows/approve-eval.ts` — best-effort HubSpot call + ⚠️ Slack notes.
- `sql/2026-07-24-hubspot-writeback-columns.sql` — the write-back migration (run by hand).

### Validation (live, 2026-07-24)

- **Existing-agent + new revenue-range property:** approved MLS `12603238` (Ron Wilstein
  `489981101794`). Verified: subject `… · EXISTING agent`, body names the Existing-contact
  template, `NOT_STARTED/EMAIL/HIGH`, owner 80608210, association, and contact
  `last_evaluation_revenue_range="$54,400 to $97,900"` + all tracking props +
  `last_evaluation_sent_date=2026-07-24`.
- **Graceful degradation:** a run before the migration correctly failed-soft (task created,
  write-back logged its reason, no throw) — proves the step is non-blocking.
- **Write-back + idempotency (post-migration):** run 1 created task `385998305982` and
  stamped `hubspot_contact_id/task_id/created_at` on eval `138192cf`; run 2 read the column
  and skipped (`already-exists`). Per-eval-row idempotency confirmed (the MLS's other eval
  row stays untouched).
- **Source gate** returns a soft skip (not a throw) for `mls_on_demand`, so the approve
  path stays clean.
- **Not yet exercised live:** a genuinely **NEW** agent (both earlier test agents now exist
  in HubSpot). The NEW code path is otherwise identical bar the subject/body strings.

**Test-artifact cleanup:** several throwaway tasks now sit on the Ron Wilstein contact
`489981101794` (Phase 1 + Phase 2 runs) — delete them in HubSpot when convenient.

## Earlier status — 2026-07-06

**The bot is fully migrated from the old laptop to this Mac mini and operational.**
Gateway + MLS watcher run detached and Slack-connected; an end-to-end test passed (the
agent processed a "set balanced revenue" adjustment, applied the locked ×1.35/×0.75
spread, and bumped the eval version).

### How it runs (launchd-managed)

The stack is supervised by two **user LaunchAgents** (`~/Library/LaunchAgents/`):
`com.longitude.pre-bot.gateway` and `com.longitude.pre-bot.watcher`. They start on
login and `KeepAlive`-restart on crash. **Do not run `npm run str:start` anymore** — it
would spawn a duplicate gateway (double-respond) and fight launchd.

```bash
# control
launchctl list | grep longitude.pre-bot                          # status (PID + last exit)
launchctl kickstart -k gui/501/com.longitude.pre-bot.gateway     # restart gateway
launchctl kickstart -k gui/501/com.longitude.pre-bot.watcher     # restart watcher
launchctl bootout   gui/501/com.longitude.pre-bot.gateway        # stop until next load/reboot
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.longitude.pre-bot.gateway.plist  # (re)load

# health check — gateway_state.json is NOT a liveness signal. It is written only on
# state *transitions*, so a healthy gateway that connected weeks ago and a gateway that
# died mid-session look identical: state="connected", updated_at old. It read
# "connected" through the entire 5-day 2026-08-10 outage.
python3 -c "import json;d=json.load(open('.hermes-runtime/gateway_state.json'))['platforms']['slack'];print(d['state'], d['updated_at'])"

# the real check — is it stuck in the reconnect loop? sample twice; a climbing count
# means the socket is dropping events and only a kickstart will fix it.
# NOTE (2026-09-11): the string is 'Socket Mode unhealthy'. The older 'Session is closed'
# does not appear in this build and returns 0 even while the socket is cycling.
grep -c 'Socket Mode unhealthy' ~/Library/Logs/longitude-pre-bot/str-bot-gateway.log; sleep 30; grep -c 'Socket Mode unhealthy' ~/Library/Logs/longitude-pre-bot/str-bot-gateway.log

tail -f ~/Library/Logs/longitude-pre-bot/str-bot-gateway.log   # and ~/Library/Logs/longitude-pre-bot/str-mls-watch.log
```

Logs stream to `~/Library/Logs/longitude-pre-bot/str-bot-gateway.log` and `~/Library/Logs/longitude-pre-bot/str-mls-watch.log`.

**Reboot persistence + FileVault:** FileVault is ON, so after a reboot/power-loss the
encrypted disk stays locked until someone enters the FileVault password at the boot
screen — no launchd job (agent or daemon) can run before that. Once entered, the user
auto-logs-in and the agents start. Net: **crash recovery is fully automatic**; a
**reboot needs one password entry**, then everything comes back. Zero-touch reboots would
require disabling FileVault (not recommended on this credentialed machine).

### Updating the Mini after a push from another machine

The Mini does not auto-pull. On the Mini, run:

```bash
cd ~/projects/Longitude-PRE-BOT && ./scripts/deploy-pull.sh
```

It fast-forwards `origin/main` and restarts **only** the services whose code changed:
`scripts/workflows/**` + `lib.ts` → no restart (each eval/review is a fresh `tsx`
subprocess that re-reads the files); `scripts/watch-mls.ts` / `browser-runtime.ts` →
restarts the watcher (long-lived); `HERMES.md` / `scripts/hermes/*` → restarts the
gateway. Refuses to run on a dirty tree; supports `--dry-run`, `--restart-both`,
`--no-restart`. Manual fallback: `git pull --ff-only` then
`launchctl kickstart -k gui/$(id -u)/com.longitude.pre-bot.{gateway,watcher}` as needed.

## What this session did — machine migration (laptop `erik` → mini `erikmikkelsen`)

Followed `MIGRATION.md`, with several machine-specific gaps that doc did not cover.
Everything below is done and verified:

- **Toolchain + Playwright.** `npx playwright install` hangs on this Mac (its Node zip
  extractor deadlocks). Browsers were installed by downloading the CDN zips and
  extracting with `ditto` (0.7s vs. an infinite hang), then writing `INSTALLATION_COMPLETE`
  markers. **Do not run `npx playwright install` here** — use the ditto method.
- **Secrets + agent brain.** Copied `.env`, `.hermes.env`, the whole `.hermes-runtime/`
  (168 MB `state.db` + memories/skills/sessions), and global `~/.hermes/`
  (`auth.json`, `config.yaml`, `.env`, `SOUL.md`).
- **Codex auth.** The model auth is `~/.hermes/auth.json` (Codex/ChatGPT backend); there
  is **no** `~/.codex` on either machine. Do not create one or point `HERMES_AUTH_FILE`
  at it.
- **Path fixups (`/Users/erik` → `/Users/erikmikkelsen`).** Rewrote `.hermes.env`, both
  `.env` files, and re-pointed the `.hermes-runtime/` symlinks (`auth.json`, `hooks`).
- **Symlink shim.** The carried `state.db` has ~14k `/Users/erik/...` references that
  drove wrong-path tool calls even after fixing skills. Created
  `/Users/erik/projects/Longitude-PRE-BOT` → real repo and `/Users/erik/.hermes` →
  `~/.hermes` (root symlinks, needed sudo) so all old paths resolve.
- **Skill path fix.** The agent's learned skill
  `.hermes-runtime/skills/devops/str-revenue-bot-operations/SKILL.md` hard-coded the old
  path; rewritten to the new home.
- **Hermes framework.** Reinstalled fresh via the NousResearch installer to
  `~/.hermes/hermes-agent`. Its venv was **missing `firecrawl` + `slack_bolt`** — added
  via `ensurepip` + pip.
- **`start-gateway.sh` fix (uncommitted).** Added a line to prepend the venv to PATH so
  `npm run str:start` works without manually activating the venv (preflight runs bare
  `python3`, which is system 3.9.6 and lacks the deps). **This edit is in the working
  tree, not yet committed — commit it so a re-clone keeps it.**
- **Eval data backfill.** Enabled Remote Login on the mini and rsync'd the laptop's
  `data/eval-*.json` (→288), `data/listing-*.json` (→616), and `inbox/thread-context` +
  `inbox/posted-reviews` (existing threads ENOENT'd without these).
- **tirith quarantine.** The transfer stamped `com.apple.quarantine` on the carried
  `.hermes-runtime/bin/tirith` binary, so Gatekeeper blocked it → recurring macOS popup +
  log noise. Cleared with `xattr -d com.apple.quarantine`.

## Outstanding / optional (none block operation)

- [x] **Commit `scripts/hermes/start-gateway.sh`** — DONE in `3653e5d` (venv-PATH fix).
- [x] **Alert on a stalled pipeline** — **DONE 2026-10-12, both halves.** The 2026-08-10
      outage ran 4 days unnoticed because nothing checked outcomes; now two jobs do.
      - *gateway:* `scripts/app-mention-alert.ts` — unanswered mentions plus provider-error
        replies, every 5 min. See "Gateway liveness alert" above.
      - *pipeline:* `scripts/pipeline-alert.ts` — every 15 min. See "Pipeline stall alert"
        below.
      - Two abandoned log-based ideas, kept as a warning: a climbing `Socket Mode unhealthy`
        count was superseded (and the 09-11 note claiming `Session is closed` "does not
        exist in this build" was simply wrong — see the correction above), and
        `gateway_state.json` freshness is useless because it only writes on state changes.
        `mls-watch-state.json`, by contrast, *is* a real per-cycle heartbeat and is what the
        pipeline alert reads.

      Alerts go out via `scripts/slack.ts` (Web API), which kept working through every
      failure. It reads `.env`; `.hermes.env`'s channel IDs were placeholders until they
      were fixed on 2026-10-12 (see above), so both files now point at `C0AR6BHQ9M1`.
      Residual gap: if outbound Slack itself breaks, nothing can reach you — would need
      email/push, probably not worth it yet.
- [x] **Timestamp the gateway log** — **DONE 2026-10-12.** Not in the framework: the
      formatter is hardcoded in vendored hermes as `'%(levelname)s %(name)s: %(message)s'`
      (no `asctime`), and `logging:` in config.yaml exposes only level/size/count — patching
      it would be machine-local and wiped by a reinstall. Instead `start-gateway.sh` pipes
      the gateway's merged output through `scripts/hermes/log-stamp.py`, which is repo-owned
      and also stamps output the Python formatter never sees (slack_bolt tracebacks, aiohttp
      errors, npm/node warnings). Verified live: every post-launch line now carries
      `2026-10-12T14:45:06-0600`.
      - `PIPESTATUS[0]` carries the gateway's own exit code to launchd, not the stamper's;
        there is a test for that. The pipeline is wrapped in `set +e` so the
        "exited with status" line and the status-file dump now also run on a failing exit
        (previously `set -e` aborted the script first and you lost both).
      - Falls back to unpiped logging with a warning if the stamper file is missing.
- [x] **Cap runaway log spam** — **DONE 2026-10-12**, same stamper. If one line repeats more
      than `LOG_STAMP_MAX_REPEATS` (20) within `LOG_STAMP_WINDOW_SECONDS` (60), further
      copies are counted and summarized rather than written. Measured: 1,000 synthetic
      `Session is closed` lines produced **14** output lines with full accounting. The
      721,686-line / 190 MB log would have been a few hundred lines.
      - **This is NOT socket backoff and does not make a dead socket recover.** Real backoff
        belongs in `slack_sdk` (third-party, inside the venv, wiped by pip) and would not
        help anyway, since `Session is closed` means the `aiohttp` session is permanently
        closed. The remedy remains a gateway restart.
      - `LOG_STAMP_DISABLE=1` passes everything through, stamped but unsuppressed.
- [ ] **Auto-recover a dead Slack socket** — the real fix for the above, still open. The
      socket dying is unrecoverable in-process but *is* detectable (a burst of
      `Session is closed`, now conveniently collapsed into one `[log-stamp] suppressed N`
      line with a timestamp). Having the gateway exit non-zero on that condition would let
      launchd's `KeepAlive` self-heal it, which is what a human kickstart does by hand
      today. Detection could also live in `pipeline-alert.ts`, which already runs every
      15 min.
- [ ] **Fix the V2-over-V3 approve resolution bug** — see the 2026-09-11 section. Live
      mis-filed rows on MLS 12603066 are still uncorrected (proposed fix specced there,
      not applied). Will recur on any multi-version eval.
- [ ] **Re-tune `session_reset`** — `idle_minutes: 1440` is chat-tuned and cost an approval
      on 09-11 when a long-idle review thread reset mid-request. Raise it substantially, or
      set `session_reset.notify: false`.
- [ ] **Consider `streaming.enabled: true`** — with streaming off, a silent backend costs
      the full ~17 min timeout before anything is logged; streaming surfaces the same
      failure via the `no SSE events` check in ~60s.
      **Blocker found 2026-10-12: editing `config.yaml` is not enough.**
      `scripts/hermes/start-gateway.sh` regenerates `.hermes-runtime/config.yaml` from
      `~/.hermes/config.yaml` on every start and *hard-codes* `streaming["enabled"] = False`
      and `streaming["transport"] = "off"` (around line 152). The start script must be
      changed too, or the override removed. Same regeneration explains why a stale value in
      `.hermes-runtime/config.yaml` is harmless — only `display.*` and `streaming.*` are
      overridden; every other key, including `tool_loop_guardrails`, passes through from
      `~/.hermes/config.yaml`, which is therefore the one file to edit.
- [ ] **Teach `deploy-pull.sh` about the data layer** — it infers restarts from
      `watch-mls.ts` / `browser-runtime.ts` only, but the watcher also imports
      `scripts/sheets.ts` → `scripts/supabase.ts` in its long-lived process. A change to
      either currently deploys without the watcher picking it up; restart it by hand until
      this is fixed.
- [x] **Reboot persistence** — DONE. Two user LaunchAgents supervise the stack with
      KeepAlive (see "How it runs" above). Custom agents (not `hermes gateway install`,
      which assumes the default `~/.hermes` home, not our managed `.hermes-runtime`).
      Reboots still need one FileVault password entry (see note above).
- [ ] **Slack scopes** — add `users:read`, `groups:read`, `mpim:read`, `mpim:history`, then
      reinstall. **Started 2026-10-12, parked before any change was made — nothing is
      half-applied.** Everything needed to resume:
      - **App is `A0AQHLH1L1F`** in `rootsventurestudio.slack.com` (confirmed from two
        independent sources: the app id embedded in `.hermes.env`'s `xapp-` token, and the
        `app_id` on the bot's own messages). Settings:
        `https://api.slack.com/apps/A0AQHLH1L1F/oauth`
      - **BLOCKER to resolve first: that URL did not load for the operator.** The app id is
        correct, so this is an access/session problem — most likely the Slack app was
        created under a *different* account (the workspace has other members, e.g.
        `U05BJ31F72Q`/Cameron) and Erik is not a collaborator on it. Next step is
        `https://api.slack.com/apps` (the app list) to see whether `longitude_str_bot` is
        even listed. If not: whoever owns the app adds Erik under *Settings →
        Collaborators*, or makes the change themselves.
      - **Current state: 13 scopes** — `chat:write`, `chat:write.public`, `files:write`,
        `files:read`, `channels:history`, `channels:read`, `reactions:read`,
        `app_mentions:read`, `im:write`, `groups:history`, `im:history`, `im:read`,
        `incoming-webhook`. Read them live from the `x-oauth-scopes` response header on any
        API call — there is no scope-listing method.
      - **Do all four scopes in one pass.** Reinstalling rotates `SLACK_BOT_TOKEN`, so
        separate trips mean repeated rotations and repeated restarts.
      - **The rotation checklist** (the bot is down between "Allow" and the restarts):
        1. `SLACK_BOT_TOKEN` appears **twice and identically** — `.env:33` and
           `.hermes.env:8`. Both must be updated. Back them up first (`.env.bak*` is
           gitignored as of `2f23907`).
        2. **Leave `SLACK_APP_TOKEN` (`xapp-`) alone** — the Socket Mode app-level token is
           created separately and is *not* rotated by a reinstall.
        3. Restart both long-lived holders: `launchctl kickstart -k
           gui/$(id -u)/com.longitude.pre-bot.{gateway,watcher}`. The `mention-alert` job
           needs nothing — it re-reads `.env` every run.
        4. Pre-rotation token fingerprint was `sha256[0:16] = 936176960d7eb84c`; confirm it
           changed.
      - **Why `users:read` matters:** without it, `users.info` *and* `users.lookupByEmail*`
        both return `missing_scope`, so no user ID can be resolved to a name from the bot.
        That is exactly how the liveness alert first got pointed at the wrong person — three
        different user IDs sit in config (`U053T09V88P` = Erik/operator, `U05BJ31F72Q` =
        Cameron, `U07UQ0YUTQQ` in `SLACK_ALLOWED_USERS`) and none could be identified
        without asking. `groups:read` additionally stops a `missing_scope` warning that
        currently loops in the gateway log on every channel-directory refresh.
- [ ] **Decommission the laptop** — keep its gateway stopped; two gateways on the same
      Slack app double-respond.
- [ ] Optional: clean up `.bak` files left under `.hermes-runtime/`, `~/.hermes/`, and
      `skills/` (safety backups from the path fixups).

## Hero-photo R2 mirror + backfill (2026-07-23)

`96136e5` added the "mirror `photo-0` to `img.longitude.network/<id>/photo-0.jpg`"
step to the manual (`mls_on_demand`) and Zillow (`zillow_on_demand`) eval paths — it
previously only ran in the MLS-review-queue path, so those PRE Site tiles showed a
placeholder. That fix is forward-only, so evals processed before it still needed their
hero pushed to R2. **Backfilled the three affected evals** (12601448, ZPID-111715943,
12602182) — all now 200 at `img.longitude.network/<id>/photo-0.jpg`.

Reusable helper for future gaps: `scripts/backfill-hero-images-r2.ts`. It scans the
Listings table for manual/Zillow rows whose `data/images/<id>/photo-0.jpg` is on disk
but missing on R2, and uploads them (idempotent; `--dry-run` to preview; pass explicit
ids to target). Run it with `.env` loaded:
`set -a; source .env; set +a; ./node_modules/.bin/tsx scripts/backfill-hero-images-r2.ts`.

## Gotchas worth remembering

- **A credential change is not live until the browser profiles are deleted.** A persistent
  Playwright profile holds the old session, so the bot keeps working as the *previous* user
  with no error to tell you. See the 2026-09-10 section.
- **Never declare a named function expression inside `page.evaluate()`** — tsx/esbuild
  rewrites it into its `__name` helper, which does not exist in the page.
- Test the bot on **fresh Slack threads**, not ones with a history of failed turns —
  failed-turn memory can re-confuse the agent (seen as `invalid_blocks` / oversized
  approval cards while it thrashed mid-migration; cleared on a clean session).
- **A "running" process is not a working one.** Both halves of the 2026-08-10 outage kept
  their processes alive and their happy-path logs green while doing nothing useful — so
  `launchctl list` and `ok: true` both lied. Verify outcomes (rows written, messages
  posted, timestamps moving), not liveness.
- Business data (Listings/Evaluations/Comparables) is in **Supabase** and PDFs in **R2**,
  so it is safe regardless of which machine runs the bot — a migration mainly moves
  credentials and local caches.
