// Client-side data access seam. Screens call these; when the backend is
// configured they hit the BFF route handlers, otherwise they fall back to the
// seeded mock data in lib/data.ts so the UI keeps working without credentials.

import { CAMPAIGNS } from "@/lib/data";
import { inListingRange, isDashboardRange } from "@/lib/date-range";
import type { Batch } from "@/lib/types";
import type { AggregatesDoc, DashboardVolume, Insight, JobStatus, JobType, JobWarning } from "@/lib/server/types";

export interface JobDto {
  jobId: string;
  type: JobType;
  status: JobStatus;
  total: number;
  done: number;
  retryAt: string | null;
  retryCount: number;
  /** Why a `rate_limited` job is paused — throttling, or a credential the job
   *  can no longer use. Null on any other status. Optional so callers (and their
   *  test doubles) that predate it keep type-checking, the same way `truncated`
   *  is above; read it as a value that may simply be absent. */
  deferReason?: "rate_limited" | "credential" | null;
  error: string | null;
  /** Non-fatal per-batch outcomes of a job that still finished — today, a
   *  batch whose upstream pull came back incomplete. Optional for the same
   *  reason `deferReason` is: older servers and test doubles omit it. */
  warnings?: JobWarning[];
  /** The batches this job pulls. Optional: older servers omit it. */
  batchIds?: string[];
  result: unknown;
  createdAt: string;
  updatedAt: string;
}

let _status: { backend: boolean; llm: boolean } | null = null;
let _statusAt = 0;
const STATUS_TTL_MS = 30_000;

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

async function responseError(res: Response, fallback: string): Promise<ApiRequestError> {
  let body: { error?: string; message?: string } = {};
  try {
    const readable = typeof res.clone === "function" ? res.clone() : res;
    body = await readable.json();
  } catch {
    // A non-JSON upstream error still gets the safe caller-supplied fallback.
  }
  return new ApiRequestError(body.message ?? fallback, res.status, body.error);
}

/** When a live BFF data call comes back 401, the magick-master session has
 *  expired (or was never authenticated) — the server has already cleared the
 *  cookie, so send the user back to login. Centralized so every screen reacts
 *  the same way; guarded against redirect loops if we're already on /login.
 *  Returns true when a redirect was triggered. */
function handleSessionExpiry(res: Response): boolean {
  if (res.status !== 401 || typeof window === "undefined") return false;
  if (!window.location.pathname.startsWith("/login")) {
    window.location.href = "/login";
  }
  return true;
}

export async function backendStatus(): Promise<{ backend: boolean; llm: boolean }> {
  if (_status && Date.now() - _statusAt < STATUS_TTL_MS) return _status;
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) throw await responseError(res, "Unable to check backend availability.");
    const j = await res.json();
    _status = { backend: !!j.backend, llm: !!j.llm };
    _statusAt = Date.now();
    return _status;
  } catch (error) {
    // A network fault is not proof that this is a demo environment. Do not
    // cache or replace production data with convincing seeded rows.
    throw error instanceof ApiRequestError
      ? error
      : new ApiRequestError("Backend availability could not be verified.", 503, "health_unavailable");
  }
}

export interface CampaignListResult {
  batches: Batch[];
  source: "live" | "mock";
  /** True when the backend stopped scanning upstream jobs at its cap, so the
   *  listing may be missing campaigns it never looked at. Always false in mock
   *  mode, where the whole set is in hand. Optional so callers (and their test
   *  doubles) that predate it keep type-checking; read it as `Boolean(...)`. */
  truncated?: boolean;
}

/** List campaigns/batches. Falls back to mock data when the backend is off.
 *  `range` is one of the Topbar's date ranges (see lib/date-range); omit it —
 *  as Dashboard and Analytics do — to get every campaign, unfiltered. An
 *  unrecognised range is dropped rather than sent, which matches how the route
 *  treats one: never narrow a listing on a value nobody understands. */
export async function listCampaigns(range?: string): Promise<CampaignListResult> {
  const { backend } = await backendStatus();
  const effective = range && isDashboardRange(range) ? range : undefined;
  if (!backend) {
    // Mock mode filters locally so the date control still behaves like the real
    // one when there are no credentials.
    const batches = effective ? CAMPAIGNS.filter((c) => inListingRange(c.date, effective)) : CAMPAIGNS;
    return { batches, source: "mock", truncated: false };
  }
  const query = effective ? `?range=${encodeURIComponent(effective)}` : "";
  const res = await fetch(`/api/campaigns${query}`, { cache: "no-store" });
  if (handleSessionExpiry(res)) throw new Error("session_expired");
  if (!res.ok) throw await responseError(res, "Unable to load campaigns.");
  const j = await res.json();
  return { batches: j.batches as Batch[], source: "live", truncated: Boolean(j.truncated) };
}

/** Resolve a known set of campaign ids without listing the account.
 *
 *  Analytics and Combine already hold the ids the customer selected; all they
 *  need back is each batch's name and totals. Going through `listCampaigns()`
 *  for that paged the whole inventory, and when that scan hit its cap the
 *  selected ids dropped out of the result and the screen reported perfectly
 *  live campaigns as "no longer available". A direct lookup cannot truncate:
 *  an id missing from the response really is missing.
 *
 *  Ids absent upstream are simply not returned, so compare what comes back
 *  against what you asked for rather than assuming a full result. */
export async function listCampaignsByIds(ids: string[]): Promise<CampaignListResult> {
  const wanted = [...new Set(ids.filter(Boolean))];
  const { backend } = await backendStatus();
  if (!backend) {
    return { batches: CAMPAIGNS.filter((c) => wanted.includes(c.id)), source: "mock", truncated: false };
  }
  if (wanted.length === 0) return { batches: [], source: "live", truncated: false };
  const query = `?ids=${encodeURIComponent(wanted.join(","))}`;
  const res = await fetch(`/api/campaigns${query}`, { cache: "no-store" });
  if (handleSessionExpiry(res)) throw new Error("session_expired");
  if (!res.ok) throw await responseError(res, "Unable to load the selected campaigns.");
  const j = await res.json();
  return { batches: j.batches as Batch[], source: "live", truncated: false };
}

export interface IngestJobResult {
  jobId: string | null;
  total: number;
  done?: number;
  /** True when every requested batch already has normalized records, so no job
   *  was enqueued. Also used after a page reload so Analyze/Combine skip a
   *  redundant pull. */
  ready?: boolean;
  /** True when the caller was attached to an already-running job. */
  existing?: boolean;
  /** True when a refresh checked upstream and found nothing new to pull. Lets
   *  the screen say so, instead of replaying a progress bar over numbers that
   *  did not move and leaving the user to wonder whether it worked. */
  upToDate?: boolean;
}

export async function createIngestJob(
  batchIds: string[],
  type: "ingest" | "merge" = "ingest",
  options?: { refresh?: boolean },
): Promise<IngestJobResult | null> {
  const { backend } = await backendStatus();
  if (!backend) return null;
  const res = await fetch("/api/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      batchIds,
      type,
      ...(options?.refresh ? { refresh: true } : {}),
    }),
  });
  if (handleSessionExpiry(res)) return null;
  if (!res.ok) throw await responseError(res, "Unable to schedule ingestion.");
  return res.json();
}

export async function getJob(jobId: string): Promise<JobDto | null> {
  const res = await fetch(`/api/jobs/${jobId}`, { cache: "no-store" });
  if (handleSessionExpiry(res)) return null;
  if (!res.ok) throw await responseError(res, "Unable to refresh job progress.");
  return res.json();
}

export function isJobNotFound(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 404 || error.code === "not_found");
}

/** Progress bar percent. In-flight jobs cap at 99 so "100" only means done. */
export function jobProgressPercent(done: number, total: number, status?: JobStatus): number {
  if (status === "done") return 100;
  if (!(total > 0)) return 0;
  return Math.min(99, Math.round((done / total) * 100));
}

export async function getAnalytics(batchIds: string[], refresh = false): Promise<AggregatesDoc | null> {
  const { backend } = await backendStatus();
  if (!backend) return null;
  const res = await fetch("/api/analytics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batchIds, refresh }),
  });
  if (handleSessionExpiry(res)) return null;
  if (!res.ok) throw await responseError(res, "Unable to load analytics.");
  const j = await res.json();
  return j.aggregates as AggregatesDoc;
}

export async function getDashboardVolume(range: string): Promise<DashboardVolume | null> {
  const { backend } = await backendStatus();
  if (!backend) return null;
  const res = await fetch("/api/dashboard", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ range }),
  });
  if (handleSessionExpiry(res)) return null;
  if (!res.ok) throw new Error(`dashboard ${res.status}`);
  const json = await res.json();
  return json.volume as DashboardVolume;
}

export async function generateInsights(batchIds: string[], refresh = false): Promise<Insight | null> {
  const { llm } = await backendStatus();
  if (!llm) throw new ApiRequestError("AI insights are not configured for this environment.", 503, "llm_not_configured");
  const res = await fetch("/api/insights", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batchIds, refresh }),
  });
  if (handleSessionExpiry(res)) throw new ApiRequestError("Your session expired.", 401, "session_expired");
  if (!res.ok) throw await responseError(res, "AI insight generation failed.");
  const j = await res.json();
  return j.insight as Insight;
}

/** Comparative insight (feature 4a): the AI narrative explaining what changed
 *  between the current selection and a baseline. Returns null when the LLM is
 *  off — the caller still renders the deterministic delta grid (computed client
 *  side via getAnalytics + diffAggregates), so only the prose degrades. */
export async function compareInsights(
  batchIds: string[],
  baselineBatchIds: string[],
  refresh = false,
): Promise<Insight | null> {
  const { llm } = await backendStatus();
  if (!llm) throw new ApiRequestError("AI insights are not configured for this environment.", 503, "llm_not_configured");
  const res = await fetch("/api/insights/compare", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batchIds, baselineBatchIds, refresh }),
  });
  if (handleSessionExpiry(res)) throw new ApiRequestError("Your session expired.", 401, "session_expired");
  if (!res.ok) throw await responseError(res, "AI comparison generation failed.");
  const j = await res.json();
  return j.insight as Insight;
}

/** Stream a chat answer token-by-token. Returns false if the backend/LLM is off
 *  (caller should fall back to its simulated response). */
export async function streamChat(
  batchIds: string[],
  message: string,
  history: { role: "user" | "assistant"; content: string }[],
  onDelta: (text: string) => void,
): Promise<boolean> {
  const { llm } = await backendStatus();
  if (!llm) throw new ApiRequestError("The campaign assistant is not configured.", 503, "llm_not_configured");
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ batchIds, message, history }),
  });
  if (handleSessionExpiry(res)) throw new ApiRequestError("Your session expired.", 401, "session_expired");
  if (!res.ok) throw await responseError(res, "The campaign assistant is unavailable.");
  if (!res.body) throw new ApiRequestError("The campaign assistant returned no response.", 502, "empty_stream");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let doneSeen = false;
  const processEvent = (evt: string) => {
    const lines = evt.split("\n");
    if (lines.some((line) => line.trim() === "event: error")) {
      throw new ApiRequestError("The campaign assistant stream failed.", 502, "stream_failed");
    }
    if (lines.some((line) => line.trim() === "event: done")) doneSeen = true;
    const line = lines.find((candidate) => candidate.startsWith("data: "));
    if (!line) return;
    try {
      const payload = JSON.parse(line.slice(6));
      if (payload.delta) onDelta(payload.delta as string);
    } catch {
      // Terminal frames carry an empty object; malformed data is ignored here,
      // but the required done frame below still prevents a false success.
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const events = buf.split("\n\n");
      buf = events.pop() ?? "";
      for (const evt of events) processEvent(evt);
    }
    buf += decoder.decode();
    for (const evt of buf.split("\n\n").filter((event) => event.trim())) processEvent(evt);
    if (!doneSeen) {
      throw new ApiRequestError("The campaign assistant response ended early.", 502, "incomplete_stream");
    }
  } catch (error) {
    await reader.cancel?.().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock?.();
  }
  return true;
}

// ---- auth ----

export interface SessionAccountInfo {
  id: string;
  name?: string;
  slug?: string;
}

export interface SessionTenantInfo {
  id: string;
  name?: string;
  slug?: string;
}

/** Exchange a Firebase ID token for a BFF session. Returns the tenants the user
 *  belongs to as of login, or throws with a readable message. The picker does
 *  not use these — it reads the live list via `listTenants()` — and the session
 *  does not store them.
 *
 *  Pass `refreshToken` whenever the sign-in produced one: the ID token dies after
 *  an hour and the session cookie lives eight, so it is the refresh token that
 *  lets the server keep the cookie's credential alive for the rest of them. */
export async function postSession(
  idToken: string,
  refreshToken?: string,
): Promise<{ tenants: SessionTenantInfo[] }> {
  const res = await fetch("/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(refreshToken ? { idToken, refreshToken } : { idToken }),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.error ? `${j.error}` : `session ${res.status}`);
  }
  const j = await res.json();
  return { tenants: (j.tenants ?? []) as SessionTenantInfo[] };
}

/** List the tenants the signed-in user belongs to, for the workspace picker.
 *  Read live by the server (the session cookie does not carry them), so unlike
 *  the cookie it can fail: returns `null` when it did — a server error or a
 *  network fault — which the picker must show as "couldn't load, retry", NOT as
 *  "you have no workspaces". `[]` is a real answer. A 401 bounces to login like
 *  every other expired-session response. */
export async function listTenants(): Promise<SessionTenantInfo[] | null> {
  try {
    const res = await fetch("/api/auth/tenants", { cache: "no-store" });
    if (handleSessionExpiry(res)) return null;
    if (!res.ok) return null;
    const j = await res.json();
    return Array.isArray(j.tenants) ? (j.tenants as SessionTenantInfo[]) : [];
  } catch {
    return null;
  }
}

/** List the accounts available within a tenant, for the cascading workspace
 *  picker. Returns [] when the backend is off or the request fails, so the UI
 *  cleanly falls back to manual account entry. */
export async function listAccounts(tenantId: string): Promise<SessionAccountInfo[]> {
  try {
    const res = await fetch(`/api/accounts?tenantId=${encodeURIComponent(tenantId)}`, {
      cache: "no-store",
    });
    if (!res.ok) return [];
    const j = await res.json();
    return (j.accounts ?? []) as SessionAccountInfo[];
  } catch {
    return [];
  }
}

/** Select the active tenant/account workspace on the session. */
export async function postContext(tenantId: string, accountId: string): Promise<void> {
  const res = await fetch("/api/auth/context", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenantId, accountId }),
  });
  // A 401 here means the session is gone/expired (not_authenticated) — bounce to
  // login instead of surfacing a confusing "check the IDs" error on the picker.
  if (handleSessionExpiry(res)) return;
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.error ? `${j.error}` : `context ${res.status}`);
  }
}

/** True once a sign-out has begun in this tab.
 *
 *  `postRefresh` checks it so an in-flight refresher cannot re-seal the cookie
 *  that logout is about to clear. iron-session is stateless: `/api/auth/refresh`
 *  reads the session, stamps it and writes it back, so a refresh that read the
 *  session BEFORE logout destroyed it would resurrect it by saving afterwards. */
let sessionEnded = false;

/** Destroy the server session cookie.
 *
 *  `POST /api/auth/logout` existed from the start but nothing ever called it —
 *  signing out only cleared React state and sessionStorage, leaving the cookie
 *  live. That was survivable while the cookie carried a credential that died
 *  within the hour; it is not now that the session can renew itself for its
 *  whole 8h life.
 *
 *  Returns whether the server actually confirmed the session was destroyed.
 *  `fetch` does not throw on a 4xx/5xx, so treating "it returned" as success
 *  reported a sign-out that never happened — precisely the shared-machine case
 *  this exists to close. Retried once, because the cost of a spurious failure
 *  report is a scary message and the cost of a missed one is a live session. */
export async function postLogout(): Promise<boolean> {
  sessionEnded = true;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST", cache: "no-store" });
      if (res.ok) return true;
    } catch {
      // Offline or unreachable — fall through to the retry, then report failure.
    }
  }
  return false;
}

/** Hand a freshly minted Firebase ID token to the BFF so the session cookie
 *  stops carrying a dead one. Called by `SessionRefresher` on every
 *  `onIdTokenChanged` and on every tab wake — never by a screen.
 *
 *  Deliberately NOT `postSession`: that route re-runs the login exchange (which
 *  stamps a login upstream) and writes a "login" log line, so routing an hourly refresh through
 *  it would invent a login event every hour. Returns false when the hand-off
 *  didn't stick (the 401 case has already redirected to /login, because the
 *  server destroys a session whose credential upstream refuses) so the caller
 *  knows not to record the token as delivered.
 */
export type RefreshOutcome =
  /** The cookie now carries this token. */
  | "delivered"
  /** Not this time — a 5xx, a network fault, or a cookie the server could not
   *  write. Offering the same token again later is worth doing. */
  | "retry"
  /** The server will not take this token, and will not take it next time
   *  either. Re-offering it is a loop with no exit. */
  | "refused";

export async function postRefresh(idToken: string): Promise<RefreshOutcome> {
  // Never hand a credential back to a session this tab is signing out of.
  if (sessionEnded) return "refused";
  const res = await fetch("/api/auth/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // The ID token only. The refresh token is the durable credential and is set
    // once, at login, from the exchange that verified it — never re-supplied
    // from the page, where it could be paired with someone else's ID token.
    body: JSON.stringify({ idToken }),
  });
  // 401 — the session is gone; `handleSessionExpiry` is already sending the user
  // to /login, so there is nothing left to hand over.
  if (handleSessionExpiry(res)) return "refused";
  // 403 — the route cannot verify this token names the session's user. That
  // answer does not change when we ask again with the same credential, so this
  // must not be retried: the refresher would otherwise re-offer it on every
  // token change, every tab focus and every wake, forever, with no backoff and
  // nothing visible to the user.
  if (res.status === 403) return "refused";
  if (!res.ok) return "retry";
  // The route answers 200 with `persisted: false` when it verified the token but
  // could not write the cookie. Reporting that as delivered would let the caller
  // mark this token done and never offer it again, leaving the session on the
  // old one; reporting it as retryable costs one attempt on the next wake.
  const body = await res.json().catch(() => ({}) as { persisted?: boolean });
  return body.persisted === false ? "retry" : "delivered";
}

export interface SessionUserInfo {
  id?: string;
  email?: string;
  name?: string;
}

export async function fetchMe(): Promise<{ authenticated: boolean; user?: SessionUserInfo | null; context: { tenantId: string; accountId: string } | null } | null> {
  const res = await fetch("/api/auth/me", { cache: "no-store" });
  if (!res.ok) return null;
  return res.json();
}

/** Trigger a CSV download via the export route (live only). */
export function downloadCsvUrl(batchIds: string[], columns: string[]): string {
  const q = new URLSearchParams({ batchIds: batchIds.join(","), columns: columns.join(",") });
  return `/api/export?${q.toString()}`;
}

/** Fetch a prepared CSV without navigating away on an API error. */
export async function downloadCsv(batchIds: string[], columns: string[]): Promise<void> {
  const url = downloadCsvUrl(batchIds, columns);
  const preflightUrl = `${url}&preflight=1`;
  const res = await fetch(preflightUrl, { cache: "no-store" });
  if (handleSessionExpiry(res)) throw new ApiRequestError("Your session expired.", 401, "session_expired");
  if (!res.ok) throw await responseError(res, "CSV download failed.");
  // Native navigation streams the response directly into the browser download
  // manager; never buffer a potentially multi-gigabyte CSV in tab memory.
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "";
  anchor.click();
}
