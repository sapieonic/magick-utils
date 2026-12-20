// The tenants a signed-in user belongs to, read live from magick-master.
//
// Deliberately NOT stored in the session cookie. The cookie used to carry the
// whole tenant list, and its size grew with every workspace a person belonged
// to: a user in eight tenants sealed to ~4.3KB, past iron-session's 4096-byte
// limit (the login 500'd as `session_too_large`), and a cookie just under it
// still overflowed Nginx's default 4KB upstream-header buffer, which answered
// the login with a bare 502 the app never saw. Either way that user could not
// sign in at all. Fetching the list when it is needed — the workspace picker,
// and validating a workspace selection — keeps the cookie's size independent of
// how many tenants anyone has, and means a removed membership stops being
// selectable at once instead of eight hours later.

import { authMe, type RawTenant } from "./magick-client";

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
