import { NextResponse } from "next/server";
import { isAuthConfigured } from "@/lib/server/env";
import { authSession, MagickApiError } from "@/lib/server/magick-client";
import { getSession, stampCredential } from "@/lib/server/session";
import { toTenantSummaries } from "@/lib/server/tenants";
import { withLogging } from "@/lib/server/http-log";
import { log } from "@/lib/server/logger";

export const POST = withLogging("auth/session", async (req: Request) => {
  if (!isAuthConfigured()) {
    return NextResponse.json({ error: "auth_not_configured" }, { status: 503 });
  }
  let body: { idToken?: string; refreshToken?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!body.idToken) {
    return NextResponse.json({ error: "missing_id_token" }, { status: 400 });
  }

  try {
    const res = await authSession(body.idToken);
    // Returned to the caller, NOT stored: the cookie's size must not depend on
    // how many tenants a user has (see `lib/server/tenants.ts`). The workspace
    // picker reads them live from `/api/auth/tenants`.
    const tenants = toTenantSummaries(res.tenants);
    const session = await getSession();
    // Stamp the credential rather than assigning `idToken`, so the session also
    // caches the token's expiry and keeps the refresh token that lets the server
    // re-mint it. A login that recorded only the ID token left the cookie holding
    // a credential that died an hour into its eight-hour life.
    stampCredential(session, body.idToken, body.refreshToken);
    session.user = {
      email: (res.user?.email as string | undefined) ?? undefined,
      name: (res.user?.name as string | undefined) ?? undefined,
      id: (res.user?.id as string | undefined) ?? undefined,
    };
    try {
      await session.save();
    } catch (err) {
      // iron-session throws outright past 4096 bytes. The cookie no longer holds
      // anything that grows with the user, so this should be unreachable — but
      // falling into the catch below would report it as "magick-master auth
      // rejected", pointing whoever debugs it at the one system working fine.
      log().error({ err }, "login failed — session cookie could not be written");
      return NextResponse.json({ error: "session_too_large" }, { status: 500 });
    }
    log().info(
      { userId: session.user.id, tenantCount: tenants.length },
      "session established (login)",
    );
    return NextResponse.json({ user: session.user, tenants });
  } catch (err) {
    const status = err instanceof MagickApiError ? err.status : 502;
    log().warn({ err, status }, "login failed — magick-master auth rejected");
    return NextResponse.json({ error: "auth_failed", detail: String(err) }, { status });
  }
});
