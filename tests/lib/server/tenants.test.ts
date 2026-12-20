import { describe, it, expect, vi, beforeEach } from "vitest";

const flags = vi.hoisted(() => ({ refresh: true }));

vi.mock("@/lib/server/env", () => ({ isTokenRefreshConfigured: () => flags.refresh }));
vi.mock("@/lib/server/magick-client", () => {
  class MagickApiError extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  }
  return { authMe: vi.fn(), MagickApiError };
});
vi.mock("@/lib/server/session", () => ({
  getFreshIdToken: vi.fn(),
  getSession: vi.fn(),
  persistRefreshedCredential: vi.fn(),
}));
// The error classes stay real: which one is thrown is the policy under test.
vi.mock("@/lib/server/firebase-token", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/firebase-token")>()),
  mintIdToken: vi.fn(),
}));

import { authMe, MagickApiError } from "@/lib/server/magick-client";
import { getFreshIdToken, getSession, persistRefreshedCredential } from "@/lib/server/session";
import { mintIdToken, TokenRefreshPermanentError, TokenRefreshTransientError } from "@/lib/server/firebase-token";
import { fetchUserTenants, lookupSessionTenants, toTenantSummaries } from "@/lib/server/tenants";

const refused = () => new (MagickApiError as unknown as new (s: number, m: string) => Error)(401, "Invalid or expired token");
const down = () => new (MagickApiError as unknown as new (s: number, m: string) => Error)(503, "down");

function fakeSession(data: Record<string, unknown> = {}) {
  return { ...data, save: vi.fn(), destroy: vi.fn() };
}

describe("toTenantSummaries", () => {
  it("keeps only id/name/slug, stringifies ids and drops id-less rows", () => {
    expect(
      toTenantSummaries([
        { id: "t1", name: "Prod", slug: "prod", settings: { big: "x".repeat(1000) } },
        { id: 42 as unknown as string, name: null, slug: null },
        { id: "", name: "empty id" },
        { name: "no id" } as never,
      ]),
    ).toEqual([{ id: "t1", name: "Prod", slug: "prod" }, { id: "42", name: undefined, slug: undefined }]);
  });

  it("answers [] for a missing or malformed list", () => {
    expect(toTenantSummaries(undefined)).toEqual([]);
    expect(toTenantSummaries(null)).toEqual([]);
    expect(toTenantSummaries({} as never)).toEqual([]);
  });
});

describe("fetchUserTenants", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads GET /auth/me (no login stamp upstream) and summarises its tenants", async () => {
    vi.mocked(authMe).mockResolvedValue({ user: { id: "u1" }, tenants: [{ id: "t1", name: "A" }] } as never);
    await expect(fetchUserTenants("tk")).resolves.toEqual([{ id: "t1", name: "A", slug: undefined }]);
    expect(authMe).toHaveBeenCalledWith("tk");
  });

  it("distinguishes 'upstream did not say' (null) from 'belongs to none' ([])", async () => {
    vi.mocked(authMe).mockResolvedValue({ user: { id: "u1" } } as never);
    await expect(fetchUserTenants("tk")).resolves.toBeNull();
    vi.mocked(authMe).mockResolvedValue({ user: { id: "u1" }, tenants: [] } as never);
    await expect(fetchUserTenants("tk")).resolves.toEqual([]);
  });

  it("propagates upstream errors for the caller to map", async () => {
    vi.mocked(authMe).mockRejectedValue(new Error("boom"));
    await expect(fetchUserTenants("tk")).rejects.toThrow("boom");
  });
});

describe("lookupSessionTenants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.refresh = true;
    vi.mocked(getFreshIdToken).mockResolvedValue("tk");
  });

  it("unauthenticated, without calling upstream, when there is no usable credential", async () => {
    vi.mocked(getFreshIdToken).mockResolvedValue(null);
    await expect(lookupSessionTenants()).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(authMe).not.toHaveBeenCalled();
  });

  it("returns the tenants on the first try", async () => {
    vi.mocked(authMe).mockResolvedValue({ tenants: [{ id: "t1" }] } as never);
    await expect(lookupSessionTenants()).resolves.toEqual({ ok: true, tenants: [{ id: "t1" }] });
    expect(mintIdToken).not.toHaveBeenCalled();
  });

  it("reports a non-401 upstream failure as unavailable and leaves the session alone", async () => {
    vi.mocked(authMe).mockRejectedValue(down());
    const result = await lookupSessionTenants();
    expect(result).toMatchObject({ ok: false, reason: "unavailable", status: 503 });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("maps a network fault to 502", async () => {
    vi.mocked(authMe).mockRejectedValue(new Error("ECONNRESET"));
    await expect(lookupSessionTenants()).resolves.toMatchObject({ ok: false, reason: "unavailable", status: 502 });
  });

  it("on a 401 re-mints, persists the new credential and retries ONCE", async () => {
    // getFreshIdToken hands back a stale token when Google was briefly down;
    // upstream refuses it. That is not a dead session.
    const session = fakeSession({ refreshToken: "r1" });
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe)
      .mockRejectedValueOnce(refused())
      .mockResolvedValueOnce({ tenants: [{ id: "t1" }] } as never);
    vi.mocked(mintIdToken).mockResolvedValue({ idToken: "fresh", refreshToken: "r2" } as never);

    await expect(lookupSessionTenants()).resolves.toEqual({ ok: true, tenants: [{ id: "t1" }] });
    expect(mintIdToken).toHaveBeenCalledWith("r1");
    expect(persistRefreshedCredential).toHaveBeenCalledWith({ idToken: "fresh", refreshToken: "r2" });
    expect(authMe).toHaveBeenNthCalledWith(2, "fresh");
    expect(authMe).toHaveBeenCalledTimes(2);
    expect(session.destroy).not.toHaveBeenCalled();
  });

  it("keeps the session when the re-mint fails transiently (Google still down)", async () => {
    const session = fakeSession({ refreshToken: "r1" });
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe).mockRejectedValue(refused());
    vi.mocked(mintIdToken).mockRejectedValue(new TokenRefreshTransientError("google unreachable"));

    await expect(lookupSessionTenants()).resolves.toMatchObject({ ok: false, reason: "unavailable", status: 503 });
    expect(session.destroy).not.toHaveBeenCalled();
    expect(authMe).toHaveBeenCalledTimes(1);
  });

  it("clears the session when the refresh token is permanently refused", async () => {
    const session = fakeSession({ refreshToken: "r1" });
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe).mockRejectedValue(refused());
    vi.mocked(mintIdToken).mockRejectedValue(new TokenRefreshPermanentError("TOKEN_EXPIRED"));

    await expect(lookupSessionTenants()).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(session.destroy).toHaveBeenCalled();
  });

  it("clears the session when upstream refuses even a freshly minted token", async () => {
    const session = fakeSession({ refreshToken: "r1" });
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe).mockRejectedValue(refused());
    vi.mocked(mintIdToken).mockResolvedValue({ idToken: "fresh", refreshToken: "r1" } as never);

    await expect(lookupSessionTenants()).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(authMe).toHaveBeenCalledTimes(2);
    expect(session.destroy).toHaveBeenCalled();
  });

  it("reports a non-401 failure on the retry as unavailable, session intact", async () => {
    const session = fakeSession({ refreshToken: "r1" });
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe).mockRejectedValueOnce(refused()).mockRejectedValueOnce(down());
    vi.mocked(mintIdToken).mockResolvedValue({ idToken: "fresh", refreshToken: "r1" } as never);

    await expect(lookupSessionTenants()).resolves.toMatchObject({ ok: false, reason: "unavailable", status: 503 });
    expect(session.destroy).not.toHaveBeenCalled();
  });

  it.each([
    ["no refresh token is stored", {}, true],
    ["the server cannot refresh (no Firebase API key)", { refreshToken: "r1" }, false],
  ])("clears the session on a 401 when %s", async (_label, data, canRefresh) => {
    flags.refresh = canRefresh;
    const session = fakeSession(data);
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe).mockRejectedValue(refused());

    await expect(lookupSessionTenants()).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(mintIdToken).not.toHaveBeenCalled();
    expect(session.destroy).toHaveBeenCalled();
  });
});
