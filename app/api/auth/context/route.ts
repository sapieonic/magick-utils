import { NextResponse } from "next/server";
import { isAuthConfigured } from "@/lib/server/env";
import { MagickApiError } from "@/lib/server/magick-client";
import { getFreshIdToken, getSession } from "@/lib/server/session";
import { fetchUserTenants } from "@/lib/server/tenants";
import { withLogging } from "@/lib/server/http-log";
import { log } from "@/lib/server/logger";
import { setRequestContext } from "@/lib/server/observability/request-context";

/** Select the active tenant/account workspace. The tenant is validated against
 *  the user's tenants read LIVE from magick-master — the session cookie no longer
 *  carries them (see `lib/server/tenants.ts`). Manual entry of a known tenant id
 *  is allowed; the account id is trusted for V1 (magick-master enforces
 *  membership on every downstream call regardless). */
export const POST = withLogging("auth/context", async (req: Request) => {
  if (!isAuthConfigured()) {
    return NextResponse.json({ error: "auth_not_configured" }, { status: 503 });
  }
  let body: { tenantId?: string; accountId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const tenantId = body.tenantId?.trim();
  const accountId = body.accountId?.trim();
  if (!tenantId || !accountId) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }
  setRequestContext({ tenantId, accountId });

  // Refreshed first, and the session read afterwards: refreshing may rewrite
  // (or destroy) the stored session, and the save below must not write back a
  // pre-refresh snapshot over the credential it just stored.
  const idToken = await getFreshIdToken();
  if (!idToken) {
    return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
  }

  let tenants;
  try {
    tenants = await fetchUserTenants(idToken);
  } catch (err) {
    const status = err instanceof MagickApiError ? err.status : 502;
    if (status === 401) {
      (await getSession()).destroy();
      log().warn({ err, tenantId }, "workspace selection refused upstream — session cleared");
      return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
    }
    // Fails CLOSED: a selection we could not check is not one we accept. The
    // picker just loaded this same list, so a failure here is transient and the
    // user's retry is cheap.
    log().error({ err, tenantId, status }, "workspace selection — could not verify tenant access");
    return NextResponse.json({ error: "tenant_check_failed" }, { status: 502 });
  }
  // `null` means upstream sent no tenant list at all — unknown, not "none", so
  // it falls through to magick-master's own per-call membership check. An empty
  // list is a definite answer and denies.
  if (tenants !== null && !tenants.some((t) => t.id === tenantId)) {
    log().warn({ tenantId }, "workspace selection denied — tenant not among the user's tenants");
    return NextResponse.json({ error: "tenant_not_accessible" }, { status: 403 });
  }

  const session = await getSession();
  session.tenantId = tenantId;
  session.accountId = accountId;
  await session.save();
  log().info({ tenantId, accountId }, "workspace context selected");
  return NextResponse.json({ ok: true, tenantId, accountId });
});
