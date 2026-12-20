@AGENTS.md

# MagickUtils

Utility tool for MagickVoice customers to **download, merge, and analyze** their voice-call and
messaging campaign data. See `PROPOSAL.md` for the full architecture and rationale.

## Stack
- **Next.js 16** (App Router, Turbopack) · **React 19** · **TypeScript** · **Tailwind v4**
- **Recharts** (charts), **lucide-react** (icons, via the `Icon` wrapper), fonts via `next/font`
  (Plus Jakarta Sans + JetBrains Mono).
- Target deploy: a **single long-running Node host** (Render/Railway/Fly) — NOT Vercel serverless —
  so long-running jobs (ingestion, CSV merge, AI analysis) can run in-process. State in **MongoDB
  Atlas**. LLM is **provider-agnostic** (OpenAI-compatible: DeepSeek/Kimi/OpenRouter, or Anthropic).

## Commands
- `npm run dev` — dev server (Turbopack). `npm run build` / `npm start` — prod build + serve.
- `npm run lint` — ESLint. `npx tsc --noEmit` — typecheck. Both must pass before a change is done.
- `npm test` — Vitest (run once). `npm run test:watch`, `npm run test:coverage`.
- Single file: `npx vitest run tests/lib/server/aggregate.test.ts`. By name: `npx vitest run -t "merge"`.
- Tests default to the **node** environment (`vitest.config.ts`); DOM/component tests opt in per-file with
  a `// @vitest-environment jsdom` comment at the top. `tests/` mirrors the source tree.

## Layout
- `app/login`, `app/workspace` — auth + tenant/account context selection.
- `app/(app)/{dashboard,campaigns,combine,analytics}` — the four main screens, behind a workspace
  guard in `app/(app)/layout.tsx` (Sidebar + Topbar shell).
- `components/ui/` — shared design-system primitives (Card, Button, Badge, Modal, Tabs, charts, etc.).
  `Icon` takes a lucide PascalCase name string: `<Icon name="Download" />`. `cx` is the classname joiner.
- `components/shell/` — Sidebar, Topbar. `components/screens/<screen>/` — per-screen pieces.
- `lib/data.ts` — **the data seam**: domain metadata, formatters, and (currently) seeded mock data.
  Swap these for real API responses when wiring the backend. `lib/types.ts` — domain types.
- `lib/store.tsx` — `AppProvider` / `useApp()`: workspace, currency, dateRange, and the batch-id
  selection passed into Combine/Analytics (sessionStorage-persisted).

## Domain model (important)
A **batch** = one bulk job's result. `selType(batch)` ∈ `ai | ivr | message` governs the hard rule:
you may only multi-select / combine / analyze-together batches of the **same selType**. `typeKey` keeps
messaging channels distinct for badges (`ai | ivr | whatsapp | telegram | email`).

`BatchDoc.dispatchType` is the upstream job's `dispatch_type` (`ai_voice_call` | `ivr_call` |
`static_call` | messaging). **Listing records must route by `dispatchType`, not `selType`** — `selType`
collapses `ivr_call` and `static_call` to `"ivr"`, so it cannot choose a surface. magick-master's
`/proxy/*` list routes each serve one type: `/proxy/calls` (AI, `calls`), `/proxy/static-calls`
(static, `calls`), `/proxy/ivr-calls` (IVR, `sessions`), `/proxy/messaging/messages` (`messages`). A
`job_id` on the wrong surface is a 400. Always send `job_id` (`sourceId`); dropping it to dodge that
400 lists the whole account. A present but unknown `dispatch_type` throws rather than inferring
`/proxy/calls` from `selType`. IVR session rows use `id`/`phone`/flat timestamps, not
`call_id`/`recipient_phone`. See BACKEND.md → *Job-scoped list surfaces*.

`BatchDoc.ingestStatus` is `none | ingesting | ready | stale | error`. **`stale` is readable** — its
published revision is what every reader sees; it just has upstream changes waiting, or may be
incomplete (an explicit `shortPull` says so to readers).
Use `isBatchReadable()` from `lib/server/types.ts` rather than comparing to `"ready"`; treating stale as
un-ingested is what produced intermittent 409s. See BACKEND.md → *Batch freshness*.

A batch carries **two totals and they mean different things**. `BatchDoc.total` is the dispatched contact
count until a revision commits and the exact ingested record count afterwards — right for everything
derived from the records (successRate, progress, exports), wrong as "how many contacts went out".
`BatchDoc.sourceTotal` is upstream's `total_contacts`, never replaced by an ingestion. Reach for
`sourceTotal ?? total` for a dispatched figure and plain `total` for a record figure, and never scale one
by the other — the ingest job's progress percentage is a fraction of summed `total`, so rendering it
against `sourceTotal` invents records. `sourceTotal` is deliberately **absent rather than 0** when
upstream reports no count, because 0 is a claim: read it with `??`, never with `$exists`/`!== undefined`
(undefined persists as BSON null).

A pull that returns **zero records for a job upstream says it dispatched** is a failure, not an empty
batch — `ingestBatch` throws rather than publishing it. Publishing it put a green "Up to date" over an
empty Analytics screen, and it was self-concealing: the empty commit collapsed `total` to 0, after which
`/api/ingest` scored the batch complete (`counts === doc.total` is `0 === 0`), enqueued nothing, and no
later refresh could reach it. **Three places** have to agree on what that fault looks like and they see it
from different angles, so they share one predicate, `isEmptyDispatchedPull`: the worker mid-pull, the
ingest route deciding what to enqueue, and `failBatchIfOwned`, which must NOT resolve such a published
revision back to `ready`/`stale` — a batch already poisoned by an older build would otherwise re-earn
`ready` on every failed retry and keep serving its empty revision. If you change one, check the others.
Only a job that PROVABLY finished dialling arms the worker's guard; a still-running, cancelled or
unreadable job must stay exempt, or healthy campaigns get an `error` no click can clear.

A pull that returns fewer **unique** records than the list surface's own `total` (a COUNT over the same
rows) is an **incomplete upstream pull**, and it fails nothing. Upstream pages over a non-unique
`created_at`, and Postgres's top-N heapsort loses tied rows *deterministically* — same rows every pass, no
writes needed — so re-pulling against an unfixed core is pure load; the worker makes one pass. It never
drops a record readers already have: rows of the served revision the pull did not return are **carried
forward** into the new revision (marked `carriedFrom`). If that union is IDENTICAL to the served revision
(same count and content fingerprint, which covers every reader-visible field — `record-fingerprint.ts`;
the usual case on a re-pull) nothing is written but the flag; otherwise it is published. Either way the
batch reads `stale` and the worker records `BatchDoc.shortPull` with a `detectedAt` — for a job still
adding rows too, as `settled: false`, because that timestamp is what rate-limits merges (an unsettled
record is honoured only while a live read shows the job still dispatching and its records stamp
unchanged; once the campaign finishes, the next merge re-pulls so the gap becomes settled and visible). Only a
**settled** gap (the job has stopped adding rows) is reader-facing (`isReaderFacingShortfall`: Analytics
notice, Combine label, per-campaign download) and gets a `JobWarning`, written in the same checkpoint
that moves the job past the batch; the job finishes `done` while its other batches publish normally.
Never derive a reader statement from `publishedRevisionMayBeShort`'s loose legacy fallback.
`needsCompletenessRepull` is the shared predicate (listing, `failBatchIfOwned`, refresh, merge). A merge
re-pulls a flagged batch only once `SHORT_PULL_REPULL_COOLDOWN_MS` has passed since its last observed
short pull; an explicit Refresh always does. The first complete pull clears the flag. Compare against
the list's `total`, never `total_contacts`. A job records the list ordering beside its cursor
(`Job.cursorOrder`) and restarts a batch from offset 0 rather than resume it under a different ORDER BY —
ascending and descending lose different tied rows. Core's `id` tiebreak should deploy first, but Utils is
safe in either order. See BACKEND.md → *Pull completeness*.

Each ingestion writes a complete new copy of a batch's records under a fresh revision, so anything that
re-ingests unnecessarily costs a full duplicate dataset. Never make a refresh unconditional; see
`bulkJobIsUnchangedSince` and `docs/runbooks/storage-recovery.md`. The skip compares master's
`records_updated_at` (core's latest row write across the job's batches) bound to `status_summary`, as
observed by the worker BEFORE the pull — never the job's `updated_at`, which master does not have — and a
`null` on either side means unknown and always re-pulls. See BACKEND.md → *Batch freshness*. The one refresh that is never skipped
is a batch already flagged `stale` — the two freshness signals can disagree, and deferring to the
timestamp there latches the batch stale with no click able to clear it.

Anything that both counts and then reads the same records (the CSV export) must resolve the published
revisions once with `resolvePublishedRecordsFilter` and pass that to both; resolving twice lets a
refresh publish in between and the two disagree.

`DATA_RETENTION_DAYS` (default 5) is the ceiling on how far back Dashboard and Analytics can see —
older batches are deleted with every record they own. It is also what bounds how long a job's stored
Firebase **refresh token** sits at rest, so `deleteJobsOlderThan` is a security control, not just
housekeeping.

The Firebase ID token in the session cookie is **perishable — one hour, under an eight-hour cookie**.
Never read `session.idToken` directly for an upstream call; go through `getTenantContext()`, which
re-mints a near-expired token. The only exception is a route that runs *before* a workspace is chosen
(`/api/auth/tenants`, `/api/accounts`, `/api/auth/context`), which has no tenant/account for
`getTenantContext()` to return and uses `getFreshIdToken()` instead. Reaching past both reintroduces the 1-hour cliff that bounced customers to
`/login` mid-session — `/api/accounts` was the last route still doing it, and it bounced anyone who
clicked "Switch workspace" after idling. See BACKEND.md → *Token refresh*.

**The session cookie must not grow with the user.** It holds the credential, the user and the selected
workspace — nothing else. It used to also carry the user's tenant list, and a user in eight tenants sealed
past iron-session's 4096 bytes (`session_too_large`) or, just under it, past Nginx's default 4KB
upstream-header buffer, which turned the login into a bare 502 while the app logged success; either way
they could not sign in. Tenants are read live (`lib/server/tenants.ts` → `/api/auth/tenants`), and
`SESSION_COOKIE_BUDGET_BYTES` is enforced by a test against real sealing. Anything user-sized goes behind
a live lookup or in MongoDB. See BACKEND.md → *Cookie budget*.

**Sentiment and Key topics have two sources, and which one wins depends on the batch.** Core's calls list
omits the `call_analysis` JSONB (it sends `null`), so records ingested from an older core carry no
analysis at all. Core now projects `analysis_sentiment_label` / `analysis_key_topics` onto every AI list
row — present (possibly null) on a projecting core, absent on an older one — and `normalizeCall` reads
`call_analysis.common.*`, then the legacy flat `call_analysis.*`, then those scalars, so records pulled
from it carry real values and the CSV export's `sentiment`/`key_topics` columns fill. The worker marks
such a batch `recordsAnalysisProjected` (every row of the pull carried the KEYS — presence, not value);
core's rollup via `lib/server/call-analysis.ts` stays the fallback, and wins outright for any selection
holding an unmarked batch (an empty one excepted), since its records would give a partial count — and if
the rollup is then unavailable, that partial series is blanked, never served beside `analysisUnavailable`
(the UI reads the flag only for its empty-state copy). **A core deploy that only adds
list columns moves no records stamp**, so already-ingested AI batches are re-pulled once — on an explicit
Refresh or merge only, and only after a one-row probe shows upstream emits the keys
(`lib/server/analysis-projection.ts`); never make that path unconditional. **Bump `AGGREGATES_VERSION`
whenever how these are computed changes** — `/api/analytics` serves a cache hit before enrichment runs,
so otherwise every pre-deploy selection keeps its old doc. See BACKEND.md → *Sentiment and key topics*.

## Status
- ✅ Full UI ported from the design handoff. `npm run dev`, `npm run build`, `npx tsc --noEmit` pass.
- ✅ Backend V1 built (see `BACKEND.md`): magick-master client, iron-session auth, MongoDB layer,
  in-process ingestion worker (`instrumentation.ts` → `lib/server/worker.ts`), pluggable LLM, and all
  BFF routes under `app/api/*` (auth, campaigns, ingest, jobs, export [streamed CSV], analytics,
  insights, chat [SSE]). `lib/api.ts` is the client seam with **mock fallback** — unset env ⇒ the UI
  runs on `lib/data.ts`; set env ⇒ live data.
- ✅ All four screens wired through `lib/api.ts`: Campaigns (list), Dashboard (stats/status-mix/recent +
  batch-derived volume series), Combine (real `merge` job poll + streamed CSV download), and Analytics
  (real ingest job poll → `getAnalytics` aggregates feed Overview/Cost/Conversation tabs; `generateInsights`
  for AI Insights; `streamChat` SSE for the chat box). Every path degrades to mock/canned when the
  backend/LLM is off, so the UI still runs with no env.
- ✅ Firebase login wired (`lib/firebase.ts`: Google + email sign-in → ID token exchanged by the BFF).
  No-ops cleanly when `NEXT_PUBLIC_FIREBASE_*` is unset (mock mode / token-paste testing).
- ✅ Token refresh (see `BACKEND.md` → *Token refresh*). A Firebase ID token lives 1h under an 8h
  cookie; it is now re-minted from a stored refresh token by the browser, by `getTenantContext()` on
  every route, and by the worker mid-job. Set `FIREBASE_API_KEY` server-side to enable it.
- ⏳ Deferred: a service credential for background jobs (needs a magick-master change) and prettier
  batch ids, both in `BACKEND.md` → *Known V1 tradeoffs*; GridFS export retention is tracked here only.

## Conventions
- Demo mode (backend off) has to answer the same controls as live mode. Seeded data has no records for
  a date filter to narrow, so anything range-dependent must be scaled by hand — a widget sitting still
  while the rest of the screen moves reads as a broken filter, not as demo data. **Scale from the figure
  the widget sits beside, not from the width of the window**: a breakdown scaled by `rangeDays()` grew
  past its own seed and drew a donut claiming more calls than the card above it. `rangeDays()`
  (`lib/date-range.ts`) is for synthetic series that have no total to anchor to; anything that
  decomposes a number scales from that number (see `mockDashboardQuality`).
- The Topbar date range is a **Dashboard and Campaigns** control. Combine and Analytics are scoped to an
  explicit batch selection, not a period, so they deliberately ignore it — don't "fix" that by wiring the
  range in, and don't add a range-dependent widget to either screen.
- Never render one control per item for an unbounded collection. The campaigns pager windows through
  `pageSlots()` (`lib/pagination.ts`); a row of several hundred page buttons overflows its card with no
  way to reach what it hides.
- Client components that use hooks/state/recharts/handlers start with `"use client";`.
- The UI is whitelabeled at runtime (`BRAND` env → `brands/<id>/`, see `brands/README.md`). Accent
  surfaces read brand tokens (`var(--accent)`, `--accent-soft`, `--accent-muted`, `--brand-grad`,
  `--cta-bg`, `--shadow-accent`) — never hardcode an indigo/violet hex for one, or it stays indigo
  under every other brand. Categorical colors (type/status/series in `lib/data.ts`) are not brand.
  Company-specific fields — `originator` (the `x-mgkvc-originator` header magick-master attributes
  traffic by), `compliance` (login-footer claims) and `promotions` — must never fall back to MagickVoice's for a
  whitelabel, including when a pack fails to load; that's why they live in `DEFAULT_BRAND` and not
  in the copyable `brands/magickvoice` pack.
- Money always goes through `fmtMoney`/`fmtMoneyFull(inr, currency)` with `currency` from `useApp()`.
- Navigation: `useRouter()` from `next/navigation`; set `analyzeTargets`/`combineTargets` via `useApp()`
  before pushing to `/analytics` or `/combine`.
- This Next.js version has breaking changes vs training data — consult `node_modules/next/dist/docs/`.
