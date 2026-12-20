import { NextResponse } from "next/server";
import { isAuthConfigured } from "@/lib/server/env";
import { lookupSessionTenants } from "@/lib/server/tenants";
import { withLogging } from "@/lib/server/http-log";
import { log } from "@/lib/server/logger";

/** The tenants the signed-in user belongs to — the workspace picker's list.
 *
 *  Read live from magick-master rather than from the session cookie, which no
 *  longer carries them: a cookie that grew with every tenant a user had locked
 *  the users with the most workspaces out of signing in at all (see
 *  `lib/server/tenants.ts`). The token is refreshed before use and, on an
 *  upstream 401, re-minted and retried once — the picker is reached after idling,
 *  routinely past the ID token's hour. */
export const GET = withLogging("auth/tenants", async () => {
  if (!isAuthConfigured()) {
    return NextResponse.json({ error: "auth_not_configured" }, { status: 503 });
  }
  const lookup = await lookupSessionTenants();
  if (lookup.ok) {
    const tenants = lookup.tenants ?? [];
    log().info({ count: tenants.length }, "listed user tenants");
    return NextResponse.json({ tenants });
  }
  if (lookup.reason === "unauthenticated") {
    return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
  }
  log().error({ err: lookup.err, status: lookup.status }, "failed to list user tenants");
  return NextResponse.json({ error: "tenants_failed", detail: String(lookup.err) }, { status: lookup.status });
});
