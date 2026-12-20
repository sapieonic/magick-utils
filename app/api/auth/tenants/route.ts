import { NextResponse } from "next/server";
import { isAuthConfigured } from "@/lib/server/env";
import { MagickApiError } from "@/lib/server/magick-client";
import { getFreshIdToken, getSession } from "@/lib/server/session";
import { fetchUserTenants } from "@/lib/server/tenants";
import { withLogging } from "@/lib/server/http-log";
import { log } from "@/lib/server/logger";

/** The tenants the signed-in user belongs to — the workspace picker's list.
 *
 *  Read live from magick-master rather than from the session cookie, which no
 *  longer carries them: a cookie that grew with every tenant a user had locked
 *  the users with the most workspaces out of signing in at all (see
 *  `lib/server/tenants.ts`). */
export const GET = withLogging("auth/tenants", async () => {
  if (!isAuthConfigured()) {
    return NextResponse.json({ error: "auth_not_configured" }, { status: 503 });
  }
  // Refreshed, not read raw: the picker is reached after idling, routinely past
  // the ID token's hour (the same reason `/api/accounts` refreshes).
  const idToken = await getFreshIdToken();
  if (!idToken) {
    return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
  }

  try {
    const tenants = (await fetchUserTenants(idToken)) ?? [];
    log().info({ count: tenants.length }, "listed user tenants");
    return NextResponse.json({ tenants });
  } catch (err) {
    const status = err instanceof MagickApiError ? err.status : 502;
    if (status === 401) {
      // Upstream refuses a token we just refreshed: the session is dead, and
      // keeping the cookie only defers the bounce to the next screen.
      (await getSession()).destroy();
      log().warn({ err }, "tenant list refused upstream — session cleared");
      return NextResponse.json({ error: "not_authenticated" }, { status: 401 });
    }
    log().error({ err, status }, "failed to list user tenants");
    return NextResponse.json({ error: "tenants_failed", detail: String(err) }, { status });
  }
});
