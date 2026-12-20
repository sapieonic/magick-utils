import { NextResponse } from "next/server";
import { isAuthConfigured } from "@/lib/server/env";
import { getFreshIdToken } from "@/lib/server/session";
import { listTenantAccounts, MagickApiError, type RawAccount } from "@/lib/server/magick-client";
import { withLogging } from "@/lib/server/http-log";
import { log } from "@/lib/server/logger";
import { setRequestContext } from "@/lib/server/observability/request-context";

/** List the accounts a user can pick within a tenant — powers the cascading
 *  account picker on the workspace screen. magick-master returns no nested
 *  accounts in /auth/session, so the picker fetches them here once a tenant is
 *  chosen.
 *
 *  Tenant membership is enforced by magick-master on this very call: the
 *  `X-Tenant-Id` it carries goes through upstream's tenant-context check, which
 *  403s a non-member ("You are not a member of this tenant"), and that status is
 *  passed straight through below. There is deliberately no local pre-check — it
 *  used to read a tenant list cached in the session cookie, and that list is
 *  what grew the cookie past the size limits (see `lib/server/tenants.ts`). */
export const GET = withLogging("accounts", async (req: Request) => {
  if (!isAuthConfigured()) {
    return NextResponse.json({ error: "auth_not_configured" }, { status: 503 });
  }
  const tenantId = new URL(req.url).searchParams.get("tenantId")?.trim();
  if (!tenantId) {
    return NextResponse.json({ error: "missing_tenant_id" }, { status: 400 });
  }
  setRequestContext({ tenantId });

  // Refreshed rather than read raw: this runs on the workspace picker, which a
  // user reaches after idling — often well past the ID token's hour. Bearer'ing
  // the stored token directly is what left this one screen still bouncing people
  // to /login after every other screen had been fixed.
  const idToken = await getFreshIdToken();
  if (!idToken) {
    return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
  }

  try {
    const res = await listTenantAccounts(idToken, tenantId);
    const accounts = (res.accounts ?? [])
      .filter((a: RawAccount) => a.status !== "deleted")
      .map((a: RawAccount) => ({
        id: String(a.id),
        name: a.name ?? undefined,
        slug: a.slug ?? undefined,
      }));
    log().info({ tenantId, count: accounts.length }, "listed tenant accounts");
    return NextResponse.json({ accounts });
  } catch (err) {
    const status = err instanceof MagickApiError ? err.status : 502;
    log().error({ err, tenantId, status }, "failed to list tenant accounts");
    return NextResponse.json({ error: "accounts_failed", detail: String(err) }, { status });
  }
});
