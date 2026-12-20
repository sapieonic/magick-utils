# Backend (V1)

A backend-for-frontend (BFF) over **magick-master**, with durable state in **MongoDB**, an in-process
**ingestion worker**, and a **provider-agnostic LLM** layer. Designed for a single long-running Node host
(Render/Railway/Fly), not serverless. See `PROPOSAL.md` for rationale.

## Graceful degradation
Everything is gated on env config. With nothing set, the app runs on seeded **mock data** and the UI is
fully functional. `GET /api/health` → `{ ok, backend, llm }` reports what's live. The client seam
`lib/api.ts` falls back to `lib/data.ts` whenever `backend`/`llm` is false.

Flags (`lib/server/env.ts`): `isAuthConfigured` (magick-master + SESSION_SECRET), `isBackendConfigured`
(+ MONGODB_URI), `isLlmConfigured` (LLM_API_KEY + LLM_MODEL).

## Configure
Copy `.env.example` → `.env.local` and fill in `MAGICK_MASTER_BASE_URL`, `SESSION_SECRET`,
`MONGODB_URI`, the `LLM_*` set, the `NEXT_PUBLIC_FIREBASE_*` web config, and `FIREBASE_API_KEY`
(the same key, readable server-side at runtime — see *Token refresh* below; without it sessions
still work but die after an hour). On boot, `instrumentation.ts` ensures Mongo indexes and starts
the worker when the backend is configured.

## Server modules (`lib/server/`)
- `env.ts` — typed config + the `*Configured` flags.
- `types.ts` — contracts: `TenantContext`, `BatchDoc`, `NormalizedRecord`, `Job`, `AggregatesDoc`, `Insight`.
- `session.ts` — iron-session cookie; `getTenantContext()` (null when not logged in / unconfigured, and
  the one place a stored ID token is refreshed before use — see *Token refresh*). Holds the credential,
  the user and the selected workspace — nothing that grows with the user (see *Cookie budget*).
- `tenants.ts` — the user's tenants, read live from magick-master `GET /auth/me` for the workspace
  picker and for validating a workspace selection. Never cached in the cookie.
- `firebase-token.ts` — exchanges a Firebase refresh token for a fresh ID token via Google's
  secure-token endpoint; classifies a failure as permanent (re-login) or transient (retry).
- `magick-client.ts` — typed magick-master client (`authSession`/`authMe`, `MagickClient` — which also
  re-mints and retries once on a 401, see *Token refresh* — with
  `listCalls`/`listIvrCalls`/`listStaticCalls`/`listMessages`, `listBulkJobs`, `statusSummary`,
  `batchAnalytics`, `exportCallsCsv`). `JOB_LIST_SURFACE` is the known-`dispatch_type` allowlist
  (see *Job-scoped list surfaces*); the worker switches exhaustively on those keys so a new type
  cannot fall through to `/proxy/calls`.
- `normalize.ts` — core call/message → `NormalizedRecord`; `buildBatchDoc`; dispatch-type mapping.
- `map.ts` — `BatchDoc` ↔ frontend `Batch`; bulk-job → `BatchDoc`. **Batch is keyed by the upstream source id.**
- `db.ts` / `repositories.ts` — cached Mongo client, collections, indexes, tenant-scoped repo functions.
- `aggregate.ts` — compute analytics aggregates from records.
- `call-analysis.ts` — fills the Conversation tab's Sentiment and Key topics from core's rollup
  when the records cannot (see *Sentiment and key topics* below).
- `analysis-projection.ts` — whether a batch's records came from a core that projects call analysis
  onto the calls list, and the one-off, probe-gated upgrade re-pull for those that did not.
- `fingerprint.ts` — stable hashes for cache keys / change detection.
- `record-fingerprint.ts` — content fingerprint of a record set (`BatchDoc.fingerprint`); covers every
  reader-visible field (see *Pull completeness*).
- `llm/` — `getLLM()` factory + `OpenAICompatibleProvider` (DeepSeek/Kimi/OpenRouter/vLLM/Ollama) and
  `AnthropicProvider`; `complete`/`stream`/`structured` (Zod-validated, retry-on-parse-fail). `INSIGHT_SCHEMA`.
- `worker.ts` — tails the `jobs` collection; ingest/merge jobs paginate magick-master, normalize, persist
  records, rebuild the `BatchDoc`. Resumable progress via `Job.done`/`cursor`.

### Token refresh

A Firebase ID token lives **one hour**; the session cookie lives eight. That gap was a live bug, not a
theoretical one: for seven of every eight hours the cookie carried a credential magick-master had
already stopped accepting, so `/campaigns` 401'd and bounced the user to `/login` mid-session, and any
ingest still running an hour after login died and **discarded its staged revision**.

The credential is now refreshed instead of being allowed to expire under a longer-lived cookie. Four
places cooperate, and they are deliberately independent so that losing one degrades rather than breaks:

1. **The browser** (`components/SessionRefresher.tsx`, mounted in `app/(app)/layout.tsx`) keeps a
   Firebase `onIdTokenChanged` subscription alive and re-posts each new token to `POST /api/auth/refresh`.
   This matters more than it looks: `lib/firebase.ts` used to be imported *only* by `app/login/page.tsx`,
   so outside `/login` no `Auth` object existed and the SDK's own refresh scheduler never ran at all.
   A `visibilitychange` check covers the sleeping-laptop case, where no timer fires for hours.
2. **Every route handler**, via `getTenantContext()`. It re-mints a near-expired token from the stored
   refresh token before handing it to any caller. This is why campaigns, ingest, export and analytics
   all inherit the fix with no per-route logic — and why reaching into `session.idToken` directly is a
   bug that reintroduces the one-hour cliff. The **only** legitimate exceptions are the workspace
   picker's routes — `/api/auth/tenants`, `/api/accounts` and `/api/auth/context` — which run before a
   workspace is chosen and so have no tenant/account for `getTenantContext()` to return; they use
   `getFreshIdToken()` instead. `/api/accounts` was the last screen still on the cliff — a user who
   idled an hour, came back to a working dashboard and clicked "Switch workspace" was bounced by the
   account cascade alone. The two tenant routes go through `lookupSessionTenants()`
   (`lib/server/tenants.ts`), which also re-mints and retries once on an upstream 401 the way
   `MagickClient` does (point 3): `authMe` has no retry of its own, and taking that 401 at face value
   would sign a user out over a token that was only stale because Google was briefly unreachable.
3. **`MagickClient` itself**, which on a magick-master 401 mints a replacement and retries the call
   **once**. This catches the case the freshness check cannot: revoking a user kills the refresh token
   while the ID token still has minutes left on it, so nothing looks stale until upstream refuses it.
   Routes pass `onCredentialRefresh: persistRefreshedCredential` so a rotated refresh token reaches the
   cookie instead of living only in that request's memory.
4. **The ingestion worker**, which carries the refresh token on the job so a long run can re-mint
   mid-flight rather than dying at the hour mark. It mints *pre-flight* too: a job resumed after a
   deferral or a host restart is holding the token from whichever request enqueued it.

`firebase-token.ts` splits failures the same way `call-analysis.ts` splits settled from momentary, and
for the same reason: a **transient** failure (5xx, network, timeout) must keep the session and retry —
Google being briefly unreachable must not sign everyone out — while a **permanent** one (`TOKEN_EXPIRED`,
`USER_DISABLED`, `USER_NOT_FOUND`, `INVALID_REFRESH_TOKEN`, `MISSING_REFRESH_TOKEN`) clears the session,
because retrying a revoked credential forever is worse than asking for a login. A permanent refusal that
surfaces inside a route is mapped to `401 session_expired` rather than a generic 502 — the client only
reacts to a 401, so anything else leaves the user staring at an error with a dead cookie nobody clears. An *unrecognised* 400 is treated as
transient on purpose: guessing "permanent" wrongly signs a working user out.

Notes for anyone changing this:
- **The refresh token is a long-lived credential at rest.** Unlike the ID token it does not expire, so
  a job must not keep one a moment longer than it needs it. `updateClaimedJob(..., { clearCredential })`
  `$unset`s both tokens in the *same atomic write* that ends a job, so a thirty-second merge does not
  leave a standing credential behind; the retention sweep (`deleteJobsOlderThan`, bounded by
  `DATA_RETENTION_DAYS`) is the **backstop** for jobs that never reach a terminal state, not the primary
  eraser. Treat it as a backstop with real gaps: it runs only from the external cron
  (`POST /api/cron/cleanup`, which 503s unless `CRON_SECRET` is set), and there is no TTL index on
  `jobs` to catch what the cron misses — `createdAt` is an ISO *string*, and Mongo TTL indexes act only
  on BSON `Date`.
- **`REDACT_PATHS` (`logger.ts`) keeps it out of log storage**, and is load-bearing for the same reason.
  Mind the caveat the file itself states: pino wildcards are single-segment, so `*.refreshToken` does
  **not** cover a nested `context.job.refreshToken`. Nothing logs a whole `Job` or `TenantContext`
  today; if you add such a call site, the redaction will not save you.
- **Cookie budget.** Two hard ceilings sit on this cookie: iron-session *throws* above 4096 bytes,
  and Nginx's `proxy_buffer_size` (4KB by default) must hold the WHOLE upstream response header block,
  `Set-Cookie` included — overflow it and Nginx answers with a bare **502** while the app logs a
  successful login. The cookie used to also carry the user's `tenants[]`, so it grew with every
  workspace they belonged to: a user in eight tenants reached 4254 bytes and could not sign in at all
  (`session_too_large`, or the login page's "session 502" just under the limit). Tenants are now read
  live (`lib/server/tenants.ts`), and the cookie holds only the credential, the user and the selected
  workspace — about 2.5–3KB depending on the ID token (2.5KB in a local run with a Google-shaped
  token; ~3.2KB for the size test's deliberately large fixture), the same for one tenant or two hundred.
  In the same local run the pre-fix code set a ~4KB cookie for eight tenants, which reproduced the
  Nginx 502 exactly; Nginx's default buffer starts refusing at roughly 3.75KB of cookie. `SESSION_COOKIE_BUDGET_BYTES` (3584) is enforced by
  `tests/lib/server/session-cookie-size.test.ts` against real sealing. **Never add a field whose size
  depends on the user** (lists, free text, upstream payloads) — put it behind a live lookup or in
  MongoDB. A cookie issued before the change sheds its `tenants` on that session's next save
  (`RETIRED_SESSION_FIELDS`). `getTenantContext()` and `/api/auth/refresh` still tolerate a failed save
  rather than letting one oversized cookie 500 every screen; login reports `session_too_large` rather
  than blaming magick-master. The deployment guide also raises Nginx's header buffer, as headroom.
- **`ttl`, not `cookieOptions.maxAge`.** Setting `maxAge` yourself takes an iron-session branch that
  leaves `ttl` at its 14-day default and derives neither value from the other — which left the seal
  replayable for ~13 days after the browser dropped the cookie. Passing `ttl` alone derives
  `maxAge = ttl - 60`.
- **A paused job carries `deferReason`.** `rate_limited` is reused as the "alive, paused, resume at
  `retryAt`" status for both throttling and an expired credential, because the scheduler treats them
  identically — but the customer must not. Combine reads `deferReason` to choose between "the upstream
  is throttling us, just wait" and "your sign-in expired; sign in again and reopen this screen". Only
  the second is actionable, and telling a signed-out user to wait sends them away from the one thing
  that rescues the merge.

### Sentiment and key topics

**Two sources, and the batch decides which one is in charge.** Core's calls LIST projects a column subset
that deliberately excludes the heavy `call_analysis` JSONB, and its formatter emits `call_analysis: null`
rather than omitting the key — so a record ingested from an older core is indistinguishable from a call
whose analysis never ran, and the CSV export's `sentiment`/`key_topics` columns (the first ticked by
default for AI batches) came out blank on every row.

1. **Per-record, from the list.** Core now projects two scalars onto every AI calls list and search row,
   which master forwards verbatim: `analysis_sentiment_label: string | null` and
   `analysis_key_topics: string[] | null`. Both keys are PRESENT (possibly null) on every row from a core
   that projects them and ABSENT on rows from an older one. `normalizeCall` (`callAnalysisFields`) takes,
   per field, `call_analysis.common.*`, then the legacy flat `call_analysis.*` (what core's own
   `call-export.ts` and rollup SQL COALESCE in), then the scalars. Labels must be non-blank strings;
   topics take the first ARRAY found (core's `COALESCE(common->key_topics, key_topics)`), keep only
   non-blank strings in upstream order, and an analysed call with no topics stays `[]` rather than
   collapsing into `null` ("no analysis") — every reader treats the two alike, the fingerprint does not.
2. **Selection rollups, from core's analytics** (below) — the fallback for records pulled before the
   projection existed.

**`BatchDoc.recordsAnalysisProjected`** is what tells them apart. The worker writes it on every AI publish
— `true` only when EVERY row the pull returned carried both keys (presence, not value: a batch nobody
analysed is fully upgraded), explicit `false` otherwise — and on the short-pull path that keeps the
published revision, because an upgrade pull of unanalysed calls fingerprints identically to what it
replaces (null fingerprints as absent) and would otherwise never be marked. Carried rows do not count:
nothing re-reads them, so counting them would only make the upgrade loop. The residual that leaves: after
a SHORT upgrade pull, rows carried forward from the previous revision keep their blank analysis while the
batch reads `true`, so they stay blank in the export until a later pull — the completeness re-pull a
short batch already gets — returns them; rare now that core's list order has an `id` tiebreak. `bulkJobToBatchDoc` carries it
through every listing (it is a `$set`; dropping it stores null). Read it with `=== true`.

**The upgrade re-pull.** A core deploy that only adds list columns writes no call row, so master's
`records_updated_at` does not move and `bulkJobIsUnchangedSince` proves every already-ingested AI batch
unchanged forever — Refresh included. `POST /api/ingest` therefore makes one exception, bounded on every
side so it cannot become a mass or repeated re-ingest:

- **Only an explicit action on that batch**: Analytics → Refresh (`refreshableBatchIds`, at the
  unchanged-stamp skip) and a merge (Combine → Generate), which feeds the CSV export — the one surface
  that reads these fields off the records, and the one that showed the blank columns. A plain Analytics
  load never re-pulls; the listing never enqueues anything.
- **Only `dispatchType === "ai_voice_call"` batches not marked `true`** (`needsAnalysisUpgrade`). IVR,
  static and messaging batches are untouched, and so is a batch whose published revision holds no
  records (`total === 0`): there is nothing to upgrade, and an empty pull can never earn the marker, so
  once another batch of the request had settled the probe to "projects" it would re-pull on every click.
  `recordsAnalysisAuthoritative` exempts such a batch for the same reason.
- **Only once upstream projects.** `createAnalysisProjectionProbe` lists ONE row of the job
  (`listCalls`, `limit: 1`) on the surface the worker pages and checks for the keys. Before core deploys
  it says no and nothing is re-pulled — a re-pull then would only write another copy of the same nulls,
  every click. Memoised per request (a deployment property, not a batch one), so a 50-batch selection
  costs one call; an empty job says nothing and the next candidate is asked.
- **A probe failure means "no upgrade"**, unlike a failed source check (which re-ingests to be safe). The
  stamp has already proven the records current in every field upstream can change; re-pulling on
  "unknown" would turn every click during a master outage into a duplicate dataset. The failure is
  memoised for the request too. A permanently dead credential is rethrown (401, session cleared).
- **Once per batch.** The re-pull's publish stamps the marker, after which the batch takes the normal
  skip again. A pull that straddles a rolling core deploy (pages served by old and new replicas) is left
  unmarked on purpose, so the next explicit action finishes it rather than stranding the old rows blank.
  The duplicate it writes is reclaimed by the superseded-revision sweep like any other.
- **Bounded in time by retention.** `DATA_RETENTION_DAYS` (default 5) deletes old batches anyway, so the
  population of pre-projection batches drains on its own within that window.

**Enrichment precedence.** `enrichWithCallAnalysis` treats the record-derived series as authoritative
only when EVERY batch in the selection is marked (`recordsAnalysisAuthoritative`): then it never
overwrites a series the records carry, and asks the rollup only for an empty one. In a mixed selection
(one batch upgraded, one not) the records hold the upgraded batch's values only, so a non-empty series is
a partial count; there the rollup — exact over every batch — replaces it (unless it came back empty for
that series, when the partial count is kept rather than replaced by nothing). When the rollup cannot be
had in a mixed selection — any failure, settled refusals (which are cached) included — both series are
BLANKED rather than served beside `analysisUnavailable`, which the Conversation tab reads only for its
empty-state copy: a partial series next to the flag would render as the complete answer. An
authoritative selection keeps its record-derived series on failure.

`call-analysis.ts` therefore asks the one endpoint that can see the blob:
`POST /bulk-dispatch-jobs/analytics` on magick-master, which fans out to core's
`/calls/batch-analytics` and aggregates both series in SQL straight off `call_analysis`. Core computes
over the union of the selection's batches in one query, so the result is exact rather than N per-batch
top-10s merged approximately here. Notes:

- **AI selections only.** IVR and messaging runs have no conversation to analyse, and magick-master
  rejects a non-`ai_voice_call` job id with a 400 rather than an empty rollup.
- **Selection-scoped rollups, not per-record fields.** They cannot reach the CSV export or anything
  else reading a `NormalizedRecord`; the list scalars above are what do. Once every batch of a selection
  is marked, the per-record numbers win and this becomes a no-op unless a series is empty.
- **Best-effort. Cacheability tracks "would asking again help?", not "did the call succeed?".**
  Those come apart both ways. A momentary failure (5xx, timeout, 401, 429) is `cacheable: false`:
  the cache key is a fingerprint of the batch set and its dataset, neither of which moves because a
  downstream call failed, so a cached blank would outlive the outage and only Refresh could clear it.
  A *settled* refusal (400 for a dispatch type with no analysis, 404 for a job upstream no longer
  has) is `cacheable: true`: it says the same thing on every retry, and marking it uncacheable would
  stop the whole aggregates doc — every other series on the screen — from ever being cached for that
  selection, forcing a full recompute from Mongo on every request.
- **Either way the doc is marked `analysisUnavailable: true`**, so the Conversation tab says "couldn't
  load" instead of asserting the records carry no AI analysis. The two look identical on screen; only
  one of them is a fact about the customer's data.
  In a mixed selection both series are also blanked (see *Enrichment precedence*), so the flag is
  never served beside a partial series.
- **Bump `AGGREGATES_VERSION` (`lib/server/fingerprint.ts`) whenever this changes.** `/api/analytics`
  serves a cache hit *before* enrichment runs, so without a bump every selection analysed before the
  deploy keeps serving its old empty doc until someone clicks Refresh or retention prunes it. The two
  **insight** caches must react to that bump too, or their prose contradicts the chart beside it:
  `/api/insights` stores the aggregates key as the Insight's `fingerprint` and rejects a hit that no
  longer matches, and `compareKey` folds the version in directly (a comparison's `fingerprint` is its
  own key, so it cannot carry the signal). Neither route persists a narrative built while the rollup
  was unreadable.
- **A settled refusal is an allow-list (`400`, `404`, `422`), not a 4xx range.** `408` is a 4xx about
  *this moment* and must stay momentary. `404` qualifies only because `fetchRollup` runs first: master
  404s the whole request when any one `job_id` is unknown and names them in `missing_job_ids`, so those
  are dropped and the rest re-asked once — one deleted campaign no longer blanks the tab for the other
  49 in a selection. A 404 that reaches the classifier therefore means the endpoint is absent or *no*
  selected job still exists.
- **A 2xx that contradicts its declared shape is momentary, not empty.** An absent or null field is a
  legitimately empty rollup; a field present but not an array is upstream breaking contract, and the
  mappers coerce it to `[]` — which must not be cached as a real "no analysis".
- **Every batch must carry a `sourceId`.** The upstream ids are `sourceId`, not `batchId`. If any is
  blank the enrichment refuses rather than silently asking about a subset and presenting it as the
  whole selection.
- **The call is the only timed-out one in `magick-client.ts`** (15s). It is the heaviest — master fans a
  whole selection's batches into one core request, answered with eleven parallel aggregate queries —
  and the only one whose caller holds a correct answer to fall back on.
- Applied at all four aggregate-computing routes (`analytics`, `insights`, `insights/compare`, `chat`)
  so the AI prose can never contradict the chart beside it.
- Upstream caps the request at 50 job ids, which is exactly `MAX_SELECTION_BATCHES`.

### Job-scoped list surfaces

magick-master's `/proxy/*` list routes each serve **one** `dispatch_type`, and core names the row
array differently per route. After master's "scope every job-scoped read to the campaign it names"
change, a `job_id` on the wrong surface is a **400** with `details` (it used to be a silent empty
`calls` page, which looked like "this campaign has no records"). The ingestion worker is the only
production list caller. Combine / Analytics / CSV export read Mongo.

| `dispatch_type` | path | row key |
|-----------------|------|---------|
| `ai_voice_call` | `/proxy/calls` | `calls` |
| `static_call` | `/proxy/static-calls` | `calls` |
| `ivr_call` | `/proxy/ivr-calls` | `sessions` |
| `whatsapp_message` / `telegram_message` / `email_message` | `/proxy/messaging/messages` | `messages` |

`selType` cannot choose a surface: it collapses `ivr_call` and `static_call` into `"ivr"`. The worker
therefore reads `dispatch_type` from the job payload (`getBulkJob`), then `BatchDoc.dispatchType`
(stamped by the campaigns listing), then infers from `selType`+`channel` only when that is
unambiguous. An IVR/static batch with no stored type **throws** rather than falling through to
`/proxy/calls`. A *present* but unknown `dispatch_type` (job payload or stored field) also throws —
it is not treated as missing, so an AI-labelled batch cannot infer `/proxy/calls` and 400. Only
genuinely absent values fall back. Resume fetches the job for this reason even though it still
withholds the `ingestedRecordsStamp` until offset 0.

Always send `job_id` (`BatchDoc.sourceId`). Dropping it to dodge a type-mismatch 400 would list the
whole account, which is the bug master's guard exists to prevent. A BatchDoc with no `sourceId`
throws rather than sending MagickUtils `batchId` as core `batch_id` — those are different filters
(job ids vs core batch UUIDs) and matched nothing, which is the bug messaging used to have.

IVR session rows use `id` / `phone` / flat timestamps, not `call_id` / `recipient_phone` / nested
`timestamps`. `normalizeCall` accepts both; a page of real `sessions` that failed as "no record id"
would otherwise look like an empty dispatched pull.

`limit` is 1–100; the worker's `PAGE_SIZE` is already 100. CSV `Content-Disposition` is RFC 6266 —
unused here, because export is Mongo.

### Pull completeness

**Mechanism.** Core pages its list surfaces with `LIMIT/OFFSET` ordered by `created_at`, which is not
unique — a dispatch chunk is one multi-row INSERT, so its rows share a timestamp. Postgres sorts each
page with a top-N heapsort bounded by `OFFSET+LIMIT`, and the order it leaves among tied rows changes
with that bound, so consecutive pages overlap and skip tied rows while the raw row count still equals
`total`. **The loss is deterministic**: on Postgres 16 with zero writes, 3,600 tied rows paged 100 at a
time came back as 3,584 unique, identical on every pass, and the union of three passes was still 3,584.
Concurrent UPDATEs (status callbacks moving heap tuples) are a secondary cause, not the main one.
Re-pulling therefore recovers nothing against an unfixed core, and every finished AI/static/IVR batch
larger than a page can come back short. In production an 8,232-call Combine came out as 8,038 rows
under a green label. The fix is core's: a unique `id` tiebreak appended to every list ordering (calls,
static, IVR and messaging). Everything below describes how Utils behaves against a core build without
that tiebreak, and how it converges once a build with it is serving.

**Deploy guidance:** deploy core's tiebreak first. Utils is safe either way — against an unfixed core it
reports the shortfall and never drops a record a reader already has; against a fixed core the next pull
of each flagged batch comes back whole and clears the flag. No migration or manual step is needed in
either order.

**Detection.** After its one pass, the worker compares the unique record count against the list
surface's own `total` (`isIncompletePaginatedPull`). On all four surfaces core computes that `total` as
`COUNT(*)` over the same WHERE the pages come from, so a unique count below it is real loss — never
compare against `total_contacts`, a different population (rejected batches and suppressed numbers never
become rows) that would flag healthy partially-failed campaigns forever. More unique records than
`total` is not loss. Not keyed on duplicates: loss can occur on a pass with none.

Every incomplete pull is RECORDED (`BatchDoc.shortPull`, with `detectedAt`), whatever the job's state —
that observation time is what rate-limits merge re-pulls. Whether it is SETTLED — reported as loss to a
reader and in a job warning — applies only once the job's row set has stopped growing
(`ROWS_SETTLED_JOB_STATUSES`:
`completed`, `dispatched`, `partially_failed`, `failed`, `cancelled`). `cancelled` and `failed` count
only once master's terminal stamp (`cancelled_at`, else `completed_at`) is older than
`ROWS_SETTLE_WINDOW_MS` (5 min): master flips the status while a dispatch request to core may still be
inserting rows, so judging inside that window put "Incomplete upstream data" on healthy just-stopped
campaigns. Inside it the pull is treated as a running job's (below) and the next pull judges it
exactly; a missing stamp counts as settled, since withholding the flag on an absence would leave a
short pull silent with nothing to bring the judgement back. That is deliberately WIDER than
the empty-pull guard's `DIALLED_JOB_STATUSES`, because this outcome fails nothing: the question is only
"will more rows appear?", and a cancelled or failed job's rows are as fixed as a completed one's.
Exempting them left the same loss silent on exactly those campaigns, sitting `stale` with nothing to
say why. A job whose detail cannot be read keeps the judgement the batch already carries (a job does
not un-stop, so a settled shortfall and its warning survive a transient upstream error); with no
previous judgement it is unknown. Still-dispatching, unrecognised and unknown jobs are recorded `settled: false` — their COUNT
can genuinely run ahead of the pages, so "upstream returned incomplete data" would be false — and are
told to nobody, but they go through exactly the same carry-forward, identical-content skip and merge
cooldown as a settled gap. Before they were recorded at all, a running campaign's short pull left
`shortPull` null: `needsCompletenessRepull` held (stamped short) while `shortPullCheckedRecently` could
not (no `detectedAt`), so every merge re-paged upstream and wrote another full copy even when nothing had
changed.

**Outcome — one pass, never a failure, never a lost record.** A short pull is not retried (retries
tripled upstream load on exactly the misbehaving batches and could not help) and does not throw (which
used to fail every other batch in the job and leave Analytics showing only an error). Instead:

1. **Carry forward.** Every record the served revision holds that this pull did not return is copied
   into the new revision (`getRevisionRecordsMissingFrom`, marked `carriedFrom`), so what is served is
   this pull's records — fresh — plus the rest of what readers already had. `BatchDoc.total` is
   `received + carried`.
2. **Unchanged → write nothing.** If that union equals the served revision record for record (same
   count, same content `fingerprint`), it is kept (`keepPublishedRevisionIfOwned`), the staged copy is
   deleted, and only the flag and the built-from stamps (`ingestedListedTotal`,
   `ingestedSourceFingerprint`, `ingestedRecordsStamp`, `sourceTotal`) are written. The carried rows are
   only written to staging after this check, so the skip writes nothing; its read cost is the served
   revision's ids (projected, `{recordId: 1}`) plus the full documents of the missing rows only, fetched
   in `$in` chunks.
3. Otherwise the union is published, flagged.

**Bounded by what upstream lists.** In every legitimate case (tie loss, an add-only running job) the
union is at most the list `total`: every carried row is a real row the pull missed. A union above it
means the served revision holds rows upstream no longer counts (deleted upstream) or ids that stopped
matching (a change in how `recordId` is derived would carry every old row and double the batch's total,
rates and export). Then nothing is carried: the pull is published alone, flagged, and an error is
logged.

| Served before the pull | Outcome | `ingestStatus` | `shortPull` |
|---|---|---|---|
| Nothing readable (first pull) | This pull published | `stale` | `carried: 0` |
| A readable revision whose rows this pull all returned, content unchanged | Kept; nothing written but the flag | `stale` | `carried: 0` |
| A readable revision with rows this pull did not return, union unchanged | Kept; nothing written but the flag | `stale` | `carried: n`, `keptPrevious: true` |
| Anything else | Union published | `stale` | `carried: n` (0 if nothing missing) |

**Why a union, not "keep whichever revision has more records".** That was the first rule, and it was
wrong in two directions. Two short pulls can each hold rows the other lacks — ascending and descending
order lose different tied rows (so the first oldest-first pull after a newest-first one does exactly
this), and a running job's successive snapshots differ — so a pull with MORE records could still drop
rows the customer had, and an equal-count pull swapped one subset for another. And a kept revision froze
every status in it until a complete pull arrived. The union never removes a record on the word of a
pull known to be incomplete and refreshes every record the pull did return. Its costs, accepted: a
carried row may be behind on status (the reader copy says so); a row deleted upstream can stay until
the union would exceed the list total (above) or the first COMPLETE pull, which publishes exactly what
upstream lists and carries nothing; and a short pull reads the served revision's ids once more, plus the
missing rows in full (no `$nin` query document). A union can reach or pass `listed` while the pull itself was short; it stays flagged
(`shortPull` set, `stale`, re-pulled after the cooldown) because its carried rows are not current.

**Resuming safely.** A resumed job reads its staging revision back and must not count rows an
interrupted attempt carried as pulled, or a short pull would read as complete: rows with `carriedFrom`
are excluded from the fetched set and dropped from staging (`deleteCarriedRecords`, a no-op on the
published revision) to be re-derived. A page write of an id that was carried clears the marker
(`replaceBatchRecords` `$unset`s it). A job also stores the list total beside its cursor
(`Job.cursorListedTotal`): a resumed pass may see only empty pages, and an empty page need not report a
total, so without it a resumed short pull would read as complete (a checkpoint from before the field
falls back, for a revision the job already published, to its stamped `ingestedListedTotal`; a total
reported by any page of the resumed pass supersedes both). If the job died after publishing the union
but before its batch transition, the staging revision IS the published one: while the resumed pull is
still short and the union within bounds, its carried rows stay part of what is served (unchanged → kept;
new pages → republished); if the resumed pull is now complete, or carrying would exceed the total, the
carried rows are deleted from that revision (`deleteCarriedRecords` with `includePublished`) and it is
republished from the pulled rows alone, so a `ready`, unflagged batch never serves a row upstream does
not list. The ownership checkpoint before a publish counts pulled rows only, so a resumed page
checkpoint never undercounts the stored progress (`checkpointJob` refuses to move `done` backwards).

The unchanged case is the common one against a core without the tiebreak: the loss is deterministic,
so every re-pull of a finished job returns the same short set, and publishing it again wrote a complete
duplicate dataset per merge, download or Refresh to change nothing a reader can see (~8k records per
Generate for the selection that surfaced this). A tie is keyed on the content fingerprint rather than
the count alone because a finished job's rows can still change (statuses, receipts, costs, post-call
fields); a tie that carries such a change is published, and once upstream stops changing the next tie
is identical and writes nothing.

**What the content fingerprint covers** (`recordsContentFingerprint`, `lib/server/record-fingerprint.ts`):
every field of every record — every export column, everything aggregates/analytics/chat/insights read,
and the whole `raw` payload — except storage metadata that differs between two copies of identical data:
`revision`, `revisionCreatedAt`, `retiredAt`, the per-record `fingerprint` stamp, and Mongo's `_id`. It
is a canonical serialization of the record (keys sorted at every level, `null`/`undefined`/absent treated
as one value as a Mongo round trip does, Dates as instants, array order kept), hashed per record and
order-independent across records. The exclusions are an explicit table,
`NORMALIZED_RECORD_FIELD_ROLES`, which `satisfies` keeps exhaustive over `NormalizedRecord`: a new field
fails `tsc` until it is classified, and a key the table has never heard of is fingerprinted rather than
dropped. It used to be a hand-picked field list (status, costs, durations, sentiment, topics, reply
text), which left out `recordingUrl`, `transcript`, `conversationSummary`, `outcome`, `timestamp`,
receipts, IVR fields and more — so a recording or transcript arriving after the campaign finished made
the next short tie read "identical", kept the batch stale and stamped it current. Covering `raw` whole
has one cost: a per-request value in an upstream list row (a signed URL, a "now") would make every tie
publish again — wasted storage, never stale data; exclude such a key by name in that table.

The formula change makes every batch's stored `fingerprint` (written by the old formula) unequal to its
next pull's, so each flagged batch **publishes once more** on its first short re-pull after the deploy
and matches from then on; the dataset-keyed aggregate and insight caches for those selections recompute
once with it. Nothing else compares this value: `datasetFingerprint` only folds it into cache keys, and
the listing only preserves it. The source-freshness skip uses `ingestedSourceFingerprint` /
`ingestedRecordsStamp`, which this does not touch, so no refresh/skip loop can result. A first pull is
published rather than refused because a brand-new customer would otherwise see nothing at all until core
deploys, while a partial dataset labelled "N of M" is both usable and honest. A settled pull finishes the
job `done`
with a `JobWarning` per affected batch — written in the same checkpoint that moves `batchIndex` past the
batch, so neither a deferral nor a kill between the two can resume the job past the batch without it
(Analytics treats a job's batches as covered by its warnings, so a lost one hid the notice entirely) — and the
other batches in the job publish normally.

**Readers.** `BatchDoc.shortPull` (`{listed, received, carried, keptPrevious, settled, detectedAt}`) is
the one reader-facing statement, surfaced as `Batch.shortfall` — but only when `settled`
(`isReaderFacingShortfall`); an unsettled one is recorded for the cooldown and shown to nobody. Only the
worker writes it, and only from the exact comparison above. It is never derived from `publishedRevisionMayBeShort`'s legacy fallback,
which is too loose to put in front of a customer. Analytics shows an amber "Upstream returned
incomplete data" notice and replaces "Up to date" with "Incomplete upstream data", using the job's
warnings for the batches it pulled and the listing for the rest — including warnings from a job that
went on to fail on a later batch, since those still describe data the charts serve. Combine's "Download
ready" label and the per-campaign download's "Your CSV is ready" state the rows the file lacks against
upstream's count ("8,038 rows — 194 fewer than upstream lists") and, separately, whether the file
carries records from an earlier load because the latest pull did not return them (and so may be behind
on status), and when another download or Generate
will actually re-pull (`repullHint`, quoting `SHORT_PULL_REPULL_COOLDOWN_MS`) or that Analytics'
Refresh data does so now — "try again later" with no time sent customers round the cooldown. The CSV
itself carries no marker.

**Convergence.** `needsCompletenessRepull` (`shortPull` set, or `publishedRevisionMayBeShort`) is the
shared predicate, and every place that has to agree uses it: the campaigns listing and
`failBatchIfOwned` resolve such a batch to `stale` rather than `ready`, the refresh path never skips
it, and **a merge re-pulls it** (Combine and the per-campaign download send no `refresh`, so without
this a re-export after the core fix would still stream the short revision) — but not within
`SHORT_PULL_REPULL_COOLDOWN_MS` (15 min) of the batch's last observed short pull
(`shortPullCheckedRecently`, keyed on `shortPull.detectedAt`, which every short re-pull re-stamps). The
re-pull is the same short set every time against an unfixed core, so re-paging each flagged batch on
each Generate was pure load from one host against master's global per-IP limit (~83 page requests per
Generate for an 8k-record selection). A settled record is honoured outright. An UNSETTLED one (taken
while the job was still adding rows) is honoured only after a live read of the job proves nothing has
moved since (`unsettledShortPullStillCurrent` in the ingest route): the job still has not stopped adding
rows, and its records stamp is known and equal to the one observed before that pull. Otherwise it is
re-pulled — in particular once the campaign finishes, or a merge inside the cooldown would stream the
mid-run snapshot under "Download ready" with no warning, since an unsettled shortfall is shown to nobody.
That re-pull is what records the shortfall as settled and reader-facing. A batch that merely *may* be short (legacy stamps from before
`shortPull` existed) has no recorded observation and is re-pulled, since that pull is what judges it. An explicit Analytics
Refresh ignores the cooldown. A plain Analytics load does not re-pull at all — it serves the flagged
data; re-pulling on every page view would re-page upstream per visit. The first complete pull publishes
with `shortPull: null` (`buildBatchDoc` writes the explicit null, since publication is a `$set`) and an
exact `ingestedListedTotal`, and the batch reads `ready` again — on the first Refresh after the core fix,
or the first merge after the cooldown. Against an unfixed core each re-pull costs one full upstream pass
and storage only for its staging copy, which is deleted at once whenever the union is unchanged; a new
revision is written only when the union differs in count or content from what readers see.

- **`ingestedListedTotal`** is stamped on every publish so "is this revision complete?" can be answered
  exactly afterwards (`publishedRevisionMayBeShort`). Revisions published before it existed fall back
  to `total < sourceTotal`, which also flags some legitimately short legacy batches; each costs one
  re-pull and is then judged exactly from the stamp that pull writes.
- **List ordering.** The client sends `sort_by=created_at&sort_order=asc` on `/proxy/calls`,
  `/proxy/static-calls` and `/proxy/ivr-calls` — master forwards the query verbatim and core allow-lists
  both values on each — so rows added while a running job is paged land in the unfetched tail instead of
  shifting every later page (under the newest-first default a new row repeats one row per page and is
  itself never fetched). It does not fix the ties, and it is not neutral while they exist: ascending and
  descending lose DIFFERENT tied rows. Two guards follow. A job checkpoints a raw OFFSET, so it records
  the ordering beside it (`Job.cursorOrder`, from `listOrderToken`); a resume whose recorded ordering
  differs — including a checkpoint with none, read as the server default (`LEGACY_LIST_ORDER`) — restarts
  the batch from offset 0 rather than append pages from another ORDER BY (never when the staging revision
  is already the published one). And the carry-forward above means the first oldest-first pull over a
  revision built newest-first cannot drop the rows only the older pull returned. Messaging gets no sort
  param: core's `messageQuerySchema` accepts none (an unknown key is stripped, not refused), so its fixed
  newest-first order — `created_at DESC`, plus `id DESC` on a core with the tiebreak — cannot be changed
  from here, and its token is the legacy one, so its resumes are unaffected.
- **The exported row count** — Combine's "Download ready" label and the per-campaign download's "Your
  CSV is ready" — is re-read from the selected batches once preparation finishes (`resolveExportFacts`
  in `lib/export-facts.ts`; each readable batch's `total` is its published record count), together with
  the shortfall (`selectionShortfall`), rather than the figure frozen before preparation, which for a
  never-ingested batch is a contact count. Combine persists those figures with the prepared export but
  re-reads them every time a finished screen mounts (a reload or back-navigation): a refresh may have
  published a newer revision in the meantime, and Download streams whatever is published when it is
  pressed. A restored figure stays up while the re-read runs or if it fails in transit; a batch that is no
  longer readable drops it back to the estimate. Until it resolves, in demo mode, or if any batch is not
  readable, the estimate stays. The merge job's `result.rowCount` is not used: it counts only the
  batches that job re-pulled.

### Batch freshness (`BatchDoc.ingestStatus`)
`none` → `ingesting` → `ready`, with `error` on failure. A published revision is also readable as
**`stale`**: upstream's job summary has moved since the revision was ingested, or the revision may be
incomplete (see *Pull completeness*), but it is still what every reader sees. Stale batches therefore serve analytics, exports and the
dashboard normally, and keep their ingested figures — including the record total. Resetting them to
`none` instead made the record count flip between page loads, 409'd the next analytics call, and drove a
full duplicate re-ingest on every campaigns listing.

Freshness is decided by comparing `sourceFingerprint` (the current upstream summary, via
`bulkJobSourceFingerprint`) with `ingestedSourceFingerprint` (what the published revision was built
from). The comparison is against what was *ingested*, not against the previous listing, so a
source that moves and moves back resolves to "ready" rather than latching stale.

**Deciding whether to re-pull is a different question and uses a different signal.** That fingerprint is
one-directional: a change proves the source moved, but no change proves nothing — it is counts, and a
recording, transcript, outcome, post-call analysis or delivery receipt lands on a row whose status does
not change. So `POST /api/ingest` with `refresh: true` skips a batch only when `bulkJobIsUnchangedSince`
holds: the job is terminal (`completed`, `partially_failed`, `failed`, `cancelled`) AND
`bulkJobRecordsStamp(job)` equals `ingestedRecordsStamp`. Anything unproven is re-pulled: redundant work
is self-cleaning, silently serving stale data is not.

The stamp is master's `records_updated_at` — the latest **core row** write across the job's batches,
derived from core's per-batch `max(updated_at)` on the same grouped read that produces `status_summary` —
bound to that `status_summary` (a max cannot see a row being deleted; the counts can). Three facts make
it trustworthy where its predecessor was not:

- **It is the right source.** The previous skip compared the job's `updated_at`, but master's
  `bulk_dispatch_jobs` has no such column and never sent one, so every stamp was null and every
  Refresh re-pulled every batch, writing a full duplicate revision each time. Even a real job-row
  timestamp would have been wrong: per-call changes are written to core's rows, never to master's job.
- **Null is unknown, never unchanged**, on either side. Master answers `null` when any batch is
  unaccounted for — an older master or core, a failed read, a batch inside core's 120 s settle window
  (core withholds a max until no in-flight transaction can still commit beneath it), and messaging
  campaigns, whose core route does not serve the freshness yet. A null never matches, not even another
  null. Documents stamped under the old meaning carry only `ingestedSourceUpdatedAt` (always null in
  practice), which nothing reads.
- **It is observed BEFORE the pull.** The worker reads the detail at offset 0, before the first page,
  and stamps that. Anything written during or after the pull therefore moves the stamp and the next
  refresh re-pulls; a stamp read after the pull could absorb a write the pull missed and hide it for
  good. Master may serve the value from its few-second cache, which can only make it older — the safe
  direction. A resumed pull stamps null.

Because the two signals are different, they can disagree, and one direction deadlocks: the listing marks
a batch `stale` while the stamp stands still, so the skip fires, nothing is pulled, and the batch stays
latched `stale` with no click able to clear it. A batch already flagged `stale` is therefore never
skipped — that flag is positive evidence the source moved, so there is nothing left to decide. Nor is a
batch `needsCompletenessRepull` holds for (see *Pull completeness*), whatever its stamp says.

For the same reason the worker stamps `ingestedSourceFingerprint` from the *listing's* view of the job
(`batch.sourceFingerprint`) rather than from the detail payload it fetches for `ingestedRecordsStamp`.
A fingerprint is only comparable with another of the same shape, and `/bulk-dispatch-jobs` and
`/bulk-dispatch-jobs/{id}` need not agree on their summary fields; stamping a detail-derived value would
mark every batch `stale` on the very next listing, forever. Being one listing behind is the safe
direction: a change that lands mid-ingestion shows up as `stale` next listing, and that refresh is no
longer skippable. The records stamp has no such problem: it is detail-to-detail on both sides.

## API routes (`app/api/`)
| Route | Method | Purpose |
|-------|--------|---------|
| `/api/health` | GET | config status |
| `/api/auth/session` | POST `{idToken}` | exchange Firebase token → store session (credential + user only), return tenants |
| `/api/auth/tenants` | GET | the user's tenants, live from magick-master `GET /auth/me` (workspace picker) |
| `/api/auth/context` | POST `{tenantId,accountId}` | select workspace (tenant validated live vs the user's tenants; fails closed) |
| `/api/auth/me` | GET | current session/user/context — cookie only, no upstream call (app-shell guard) |
| `/api/accounts` | GET `?tenantId=` | a tenant's accounts (magick-master `GET /accounts`; it enforces membership) |
| `/api/auth/logout` | POST | destroy session |
| `/api/campaigns` | GET `?range=`\|`?ids=` | list batches (bulk-dispatch jobs → BatchDocs) |
| `/api/ingest` | POST `{batchIds,type?}` | enqueue ingest/merge job → `{jobId,total}` |
| `/api/jobs/[id]` | GET | job status/progress (idToken stripped); `warnings` lists batches whose pull came back incomplete |
| `/api/export` | GET/POST `{batchIds,columns}` | streamed CSV from Mongo records (409 if not ingested) |
| `/api/analytics` | POST `{batchIds,refresh?}` | compute/cache aggregates (409 if not ingested) |
| `/api/insights` | POST `{batchIds,refresh?}` | LLM insight, cached by fingerprint + configured `LLM_MODEL` |
| `/api/chat` | POST `{batchIds,message,history?}` | SSE-streamed grounded Q&A |
| `/api/cron/cleanup` | POST | prune stale data (Bearer `CRON_SECRET`); returns `{deleted}` counts |

`/api/campaigns` has two modes. `?range=` (or no param, meaning All time) lists the account by paging
upstream bulk-dispatch jobs, capped at `MAX_BULK_JOBS_SCANNED` and reporting `truncated` when it stops
early — that flag must be surfaced, or a capped listing reads to the customer as deleted data. `?ids=`
resolves a known selection directly instead, with no scan and no truncation; Analytics uses it, since
listing thousands of jobs to name a handful of selected ones was both slow and, once truncated, made
live campaigns look deleted. An id the upstream no longer has is simply absent from the response.

Typical flow: log in → pick workspace → `GET /api/campaigns` → `POST /api/ingest` for a selection →
poll `GET /api/jobs/:id` → then `analytics` / `insights` / `export` work against the ingested records.

## Scheduled cleanup
`POST /api/cron/cleanup` enforces a retention window across persisted application data so the MongoDB
Atlas free tier stays small. The window is `DATA_RETENTION_DAYS` (default 5) and covers cached
**aggregates**, all **jobs**, cached **insights**, and every source **batch** older than the window
together with all normalized **records** owned by that batch. The batch's immutable upstream creation
date is the retention clock, so listing campaigns again cannot extend the lifetime of old data.

**This window is also the product limit on history.** Campaigns older than it are gone, so the Dashboard
and Analytics cannot show "previous months" until it is raised. Raising it costs storage roughly in
proportion, so size it against the cluster the deployment actually has.

Retired **record revisions** are not on that clock. Each ingestion stages a complete new copy of a
batch's records under a fresh revision and publishes it atomically; the superseded copy is unreachable
from that moment on. Reclaiming it waits out `SUPERSEDED_REVISION_GRACE_MS` — the window in which a
reader may already have resolved the old pointer, sized to outlast a slowly-drained CSV export, not
just a query. So the worker does two passes: on publish it reclaims copies left by *earlier* ingestions
of the same batch (already past the window), and it schedules a second pass for the copy it just
superseded. This endpoint is the backstop for anything a restart cut short.

A restart can also leave rows that never receive the marker at all — a revision
orphaned when the process died between publishing and retiring, or a staging revision abandoned
mid-ingestion. Those are invisible to the marker-based sweep, so the worker clears them per batch
before it stages (`deleteOrphanedRecordRevisions`), sparing the published revision and its own
staging one. The cron runs the same reclamation across every batch
(`deleteOrphanedRecordRevisionsEverywhere`, reported as `orphanedRevisions`), so a batch that is never
ingested again does not hold its orphan until the batch itself ages out. That pass chunks its query by
batch and spares each batch's `publishedRevision` and in-flight `ingestJobId`; the bound matters, since
the unbounded exclusion list it replaced could exceed MongoDB's 16 MB command limit and fail the whole
cleanup.

Reclamation keys on the `retiredAt` marker alone. Only `retireBatchRevision` sets it, and it refuses to
mark a batch's current `publishedRevision`; revision ids are job ids and are never reused, so a marked
row can never become readable again. Holding these duplicates for days instead is what previously let
repeated "Refresh data" clicks exhaust the cluster's storage for every tenant.

The endpoint runs without a user session, guarded by a shared Bearer secret (`CRON_SECRET`). It's driven
by a daily GitHub Actions cron (`.github/workflows/cleanup.yml`) for the `production` and `dedicated`
GitHub Environments. Each environment needs a `CLEANUP_URL` environment variable (the deployed endpoint
URL) and a `CRON_SECRET` environment secret (matching that deployment's app env). Returns 503 until both
`MONGODB_URI` and `CRON_SECRET` are configured.

## Client seam (`lib/api.ts`)
`listCampaigns`, `createIngestJob`, `getJob`, `getAnalytics`, `generateInsights`, `streamChat`,
`downloadCsvUrl`, `backendStatus`. Each no-ops to mock when the backend/LLM is off. **All four screens**
(Campaigns, Dashboard, Combine, Analytics) now consume this seam — each falls back to `lib/data.ts`
mock/canned output when the backend/LLM is off.

## Local testing against the live (read-only) services
1. `cp .env.example .env.local` and fill: `MAGICK_MASTER_BASE_URL`, `SESSION_SECRET` (≥32 chars),
   `MONGODB_URI`, the `LLM_*` set. Optionally `NEXT_PUBLIC_FIREBASE_*` for a real Google/email login.
2. `npm run dev`, then open `/login`. `GET /api/health` should report `{backend:true, llm:true}`.
3. **Authenticate** (to get a session cookie):
   - If `NEXT_PUBLIC_FIREBASE_*` is set → use **Continue with Google** or email/password (real Firebase).
   - Otherwise → expand **“Sign in with a Firebase ID token (testing)”**, paste a valid Firebase ID
     token (grab one from the real MagickVoice app's DevTools, or via the Firebase CLI), → **Use ID token**.
4. On `/workspace`, the dropdown is populated from your real tenants (`/api/auth/tenants` → magick-master
   `GET /auth/me`, read live — never from the cookie). Pick a tenant and its
   **accounts cascade in** (fetched from magick-master `GET /accounts` via `/api/accounts?tenantId=`) — a
   sole account auto-selects, several open a picker, and manual entry still works if none come back. →
   **Continue** (calls `/api/auth/context`, which magick-master membership-checks).
5. `/campaigns` now lists your real bulk-dispatch jobs (read-only).
6. Dashboard, Combine and Analytics are live too — all four screens read through `lib/api.ts`.
   You can also exercise the pipeline directly with the session cookie, e.g.:
   ```bash
   # after logging in via the browser, copy the mu_session cookie, then:
   curl -s localhost:3000/api/ingest -X POST -H 'Content-Type: application/json' \
        -H 'Cookie: mu_session=...' -d '{"batchIds":["<sourceId>"]}'
   curl -s localhost:3000/api/jobs/<jobId> -H 'Cookie: mu_session=...'
   curl -s localhost:3000/api/analytics -X POST -H 'Content-Type: application/json' \
        -H 'Cookie: mu_session=...' -d '{"batchIds":["<sourceId>"]}'
   curl -s localhost:3000/api/insights -X POST -H 'Content-Type: application/json' \
        -H 'Cookie: mu_session=...' -d '{"batchIds":["<sourceId>"]}'
   curl -s 'localhost:3000/api/export?batchIds=<sourceId>'  -H 'Cookie: mu_session=...'
   ```
   (Everything is read-only against magick-master; only our own Mongo is written.)

## Known V1 tradeoffs (iterate later)
- ~~The caller's Firebase ID token is stored on ingest jobs — revisit with refresh tokens.~~ **Done**:
  jobs now carry a refresh token and re-mint mid-run (see *Token refresh*). What remains deferred is a
  **service credential** for background jobs, which would decouple ingestion from any user's session
  entirely; it needs a magick-master-side change, so it is tracked separately.
- Batch id = upstream source id (a UUID) for key consistency; `humanBatchId()` exists for a prettier
  display id later.
- `statusSummary` proxy path is best-effort (tolerates 404). Fingerprints currently recompute from
  ingested counts. CSV export requires prior ingestion (no on-the-fly proxy passthrough yet).
- The provider and model are fully backend-controlled via `LLM_PROVIDER`, `LLM_MODEL`, and `LLM_BASE_URL`.
