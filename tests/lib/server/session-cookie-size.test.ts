import { beforeEach, describe, expect, it, vi } from "vitest";

// Real iron-session, real `getSession()`, real sealing: only the request's
// cookie jar is faked. Measuring a double would prove nothing about the bytes a
// browser — and the Nginx in front of the app — actually receive.
const jar = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => {
      jar.set(name, value);
    },
  }),
}));

vi.mock("@/lib/server/env", () => ({
  env: { sessionSecret: "s".repeat(32), sessionCookieName: "mu_session" },
  isAuthConfigured: () => true,
  isTokenRefreshConfigured: () => true,
}));

import { sealData, unsealData } from "iron-session";
import {
  getSession,
  sessionOptions,
  stampCredential,
  SESSION_COOKIE_BUDGET_BYTES,
  SESSION_MAX_AGE_SECONDS,
} from "@/lib/server/session";

const UUID = "fd8fc687-44f6-4bed-b14e-025f2c0dd1e4";
const REFRESH_TOKEN = "R".repeat(400);

/** A Firebase-shaped ID token padded to `length`, with a real `exp` claim. A
 *  Google sign-in token (name, picture URL, identities) runs ~1.1–1.2KB; this
 *  fixture is deliberately on the large side of that. */
function bigIdToken(length = 1400): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k", typ: "JWT" })).toString("base64url");
  const claims = { exp: Math.floor(Date.now() / 1000) + 3600, pad: "" };
  const skeleton = `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;
  const signature = "S".repeat(342);
  // Grow the claims until the whole token reaches the requested length.
  claims.pad = "p".repeat(Math.max(0, Math.floor(((length - skeleton.length - signature.length) * 3) / 4)));
  return `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${signature}`;
}

/** What iron-session itself measures before refusing a cookie (name + seal +
 *  serialized options) — the figure in its "Cookie length is too big" error. */
function cookieLength(): number {
  const seal = jar.get("mu_session") ?? "";
  return "mu_session".length + seal.length + JSON.stringify({ ...sessionOptions().cookieOptions, maxAge: SESSION_MAX_AGE_SECONDS - 60 }).length;
}

async function writeLargestRealisticSession() {
  const session = await getSession();
  stampCredential(session, bigIdToken(), REFRESH_TOKEN);
  session.user = {
    id: UUID,
    email: `${"someone.with.a.long.name"}@${"a-rather-long-company-domain"}.example.com`,
    name: "A Person With A Fairly Long Display Name",
  };
  session.tenantId = UUID;
  session.accountId = UUID;
  await session.save();
}

beforeEach(() => jar.clear());

describe("session cookie size", () => {
  it("fits the budget, with room to spare, for a large credential and identity", async () => {
    await writeLargestRealisticSession();
    expect(cookieLength()).toBeLessThanOrEqual(SESSION_COOKIE_BUDGET_BYTES);
    // Headroom for a token that grows a little (a longer name or picture URL).
    // If a change eats this, it is adding user-sized data: see the budget's doc.
    expect(SESSION_COOKIE_BUDGET_BYTES - cookieLength()).toBeGreaterThanOrEqual(200);
  });

  it("pins the budget ≥512 bytes under 4096, so raising it is a deliberate test change", () => {
    // Not a size measurement (the tests around it are) — a policy pin. The budget
    // is only useful if it is meaningfully under both hard ceilings: iron-session's
    // 4096, and Nginx's 4KB proxy buffer, which must also hold every other
    // response header (it starts refusing at roughly 3.75KB of cookie). A cookie
    // under the first but not the second produced the bare "session 502" at login.
    expect(SESSION_COOKIE_BUDGET_BYTES).toBeLessThanOrEqual(4096 - 512);
  });

  it("does not grow with the number of tenants a user belongs to", async () => {
    // Logging in as someone in one tenant or in two hundred writes the same
    // cookie: the tenant list is read live and never stored.
    const { POST } = await importLoginWith(200);
    const res = await POST(loginRequest());
    expect(res.status).toBe(200);
    const withMany = cookieLength();

    jar.clear();
    const one = await importLoginWith(1);
    expect((await one.POST(loginRequest())).status).toBe(200);
    expect(cookieLength()).toBe(withMany);
    expect(withMany).toBeLessThanOrEqual(SESSION_COOKIE_BUDGET_BYTES);
  });

  it("sheds the tenant list a pre-change cookie carries, on that session's next save", async () => {
    // A cookie issued by an older build: the same credential plus eight tenants.
    const legacy = {
      idToken: bigIdToken(),
      refreshToken: REFRESH_TOKEN,
      user: { id: UUID, email: "person@example.com", name: "Person" },
      tenants: Array.from({ length: 8 }, (_, i) => ({ id: UUID, name: `Tenant Workspace ${i}`, slug: `tenant-workspace-${i}`, accounts: [] })),
      tenantId: UUID,
      accountId: UUID,
    };
    jar.set("mu_session", await sealData(legacy, { password: "s".repeat(32), ttl: SESSION_MAX_AGE_SECONDS }));
    const before = cookieLength();

    const session = await getSession();
    expect(session).not.toHaveProperty("tenants");
    // Everything else the old cookie held is still there.
    expect(session.tenantId).toBe(UUID);
    expect(session.refreshToken).toBe(legacy.refreshToken);

    await session.save();
    const rewritten = await unsealData<Record<string, unknown>>(jar.get("mu_session")!, {
      password: "s".repeat(32),
      ttl: SESSION_MAX_AGE_SECONDS,
    });
    expect(rewritten).not.toHaveProperty("tenants");
    expect(rewritten.accountId).toBe(UUID);
    expect(cookieLength()).toBeLessThan(before);
    expect(cookieLength()).toBeLessThanOrEqual(SESSION_COOKIE_BUDGET_BYTES);
  });
});

// ---- login route harness --------------------------------------------------

function loginRequest() {
  return new Request("http://localhost/api/auth/session", {
    method: "POST",
    body: JSON.stringify({ idToken: bigIdToken(), refreshToken: REFRESH_TOKEN }),
  });
}

/** The real login route over the real session, with magick-master answering
 *  that the user belongs to `tenantCount` tenants. */
async function importLoginWith(tenantCount: number) {
  vi.resetModules();
  vi.doMock("@/lib/server/magick-client", () => ({
    MagickApiError: class extends Error {},
    authSession: async () => ({
      user: { id: UUID, email: "person@example.com", name: "Person" },
      tenants: Array.from({ length: tenantCount }, (_, i) => ({
        id: `${UUID.slice(0, -4)}${String(i).padStart(4, "0")}`,
        name: `Tenant Workspace Number ${i}`,
        slug: `tenant-workspace-number-${i}`,
      })),
    }),
  }));
  return import("@/app/api/auth/session/route");
}
