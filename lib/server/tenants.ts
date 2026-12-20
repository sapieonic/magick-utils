// The tenants a signed-in user belongs to, read live from magick-master.
//
// Deliberately NOT stored in the session cookie. The cookie used to carry the
// whole tenant list, and its size grew with every workspace a person belonged
// to: a user in eight tenants reached 4254 bytes, past iron-session's 4096-byte
// limit (the login 500'd as `session_too_large`), and a cookie just under it
// still overflowed Nginx's default 4KB upstream-header buffer, which answered
// the login with a bare 502 the app never saw. Either way that user could not
// sign in at all. Fetching the list when it is needed — the workspace picker,
// and validating a workspace selection — keeps the cookie's size independent of
// how many tenants anyone has, and means a removed membership stops being
// selectable at once instead of eight hours later.

import { isTokenRefreshConfigured } from "./env";
import { mintIdToken, TokenRefreshPermanentError } from "./firebase-token";
import { log } from "./logger";
import { authMe, MagickApiError, type RawTenant } from "./magick-client";
import { getFreshIdToken, getSession, persistRefreshedCredential } from "./session";

export interface TenantSummary {
  id: string;
  name?: string;
  slug?: string;
}

/** Project upstream tenant rows to the fields the UI uses. Upstream sends whole
 *  tenant records (settings and all); only these three ever leave this server. */
export function toTenantSummaries(raw: RawTenant[] | null | undefined): TenantSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: TenantSummary[] = [];
  for (const t of raw) {
    const id = t?.id;
    if (id === undefined || id === null || id === "") continue;
    out.push({
      id: String(id),
      name: t.name ?? undefined,
      slug: t.slug ?? undefined,
    });
  }
  return out;
}

/** The user's tenants, per magick-master's `GET /auth/me`.
 *
 *  `GET /auth/me`, not `POST /auth/session`: both list the same tenants (the
 *  same `listByUserId` query upstream), but the session exchange also stamps a
 *  login on the user, and this runs on every visit to the workspace picker.
 *
 *  Returns `null` when the response carries no `tenants` array at all — that is
 *  "upstream did not say", which is not the same claim as `[]` ("belongs to
 *  none"). Callers that gate on membership must treat `null` as unknown.
 *  Throws whatever `authMe` throws (`MagickApiError` for an upstream status). */
export async function fetchUserTenants(idToken: string): Promise<TenantSummary[] | null> {
  const me = await authMe(idToken);
  if (!Array.isArray(me?.tenants)) return null;
  return toTenantSummaries(me.tenants);
}

export type SessionTenantLookup =
  /** `tenants` is `null` when upstream sent no list at all (see `fetchUserTenants`). */
  | { ok: true; tenants: TenantSummary[] | null }
  /** The session cannot authenticate and has been cleared (or never existed). */
  | { ok: false; reason: "unauthenticated" }
  /** The lookup failed for a reason that says nothing about the credential —
   *  the session is left intact. `status` is upstream's, or 502 for a fault. */
  | { ok: false; reason: "unavailable"; status: number; err: unknown };

/** The signed-in user's tenants, for the routes that run before a workspace is
 *  chosen (the picker's list, and validating a selection).
 *
 *  A 401 from upstream is NOT taken at face value. When Google is briefly
 *  unreachable, `getFreshIdToken()` deliberately hands back the existing token
 *  even if it has expired, on the promise that "the stale token's own 401
 *  handling already exists downstream". `MagickClient` keeps that promise by
 *  minting and retrying once; `authMe` is a plain call with no such handling, so
 *  this does the same here. Treating that 401 as a dead session instead would
 *  destroy a refresh token that works again the moment Google recovers.
 *
 *  - 401, then a fresh mint, then 401 again → upstream refuses a genuinely live
 *    token (membership or user revoked): the session is cleared.
 *  - 401 and the refresh token is permanently refused → the session is cleared.
 *  - 401 and the mint fails transiently → `unavailable`; the session survives.
 *  - 401 with nothing to mint from (no refresh token, or no Firebase API key
 *    server-side) → the token's own death is final: the session is cleared. */
export async function lookupSessionTenants(): Promise<SessionTenantLookup> {
  const idToken = await getFreshIdToken();
  if (!idToken) return { ok: false, reason: "unauthenticated" };

  try {
    return { ok: true, tenants: await fetchUserTenants(idToken) };
  } catch (err) {
    if (!(err instanceof MagickApiError) || err.status !== 401) {
      return { ok: false, reason: "unavailable", status: statusOf(err), err };
    }
  }

  // Upstream refused the token. Mint once and retry, as MagickClient does.
  const session = await getSession();
  const refreshToken = session.refreshToken;
  if (!refreshToken || !isTokenRefreshConfigured()) {
    session.destroy();
    log().warn("tenant lookup refused upstream and the session cannot re-mint — session cleared");
    return { ok: false, reason: "unauthenticated" };
  }
  let minted;
  try {
    minted = await mintIdToken(refreshToken);
  } catch (mintErr) {
    if (mintErr instanceof TokenRefreshPermanentError) {
      session.destroy();
      log().warn({ reason: mintErr.reason }, "tenant lookup: refresh token permanently refused — session cleared");
      return { ok: false, reason: "unauthenticated" };
    }
    log().warn({ err: mintErr }, "tenant lookup: could not re-mint after a 401; session left intact");
    return { ok: false, reason: "unavailable", status: 503, err: mintErr };
  }
  await persistRefreshedCredential(minted);

  try {
    return { ok: true, tenants: await fetchUserTenants(minted.idToken) };
  } catch (err) {
    if (err instanceof MagickApiError && err.status === 401) {
      (await getSession()).destroy();
      log().warn("tenant lookup refused a freshly minted token — session cleared");
      return { ok: false, reason: "unauthenticated" };
    }
    return { ok: false, reason: "unavailable", status: statusOf(err), err };
  }
}

function statusOf(err: unknown): number {
  return err instanceof MagickApiError ? err.status : 502;
}
