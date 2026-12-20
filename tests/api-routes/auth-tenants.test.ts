import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/server/env", () => ({
  isAuthConfigured: vi.fn(),
  isTokenRefreshConfigured: () => true,
}));

vi.mock("@/lib/server/session", () => ({
  getSession: vi.fn(),
  getFreshIdToken: vi.fn(),
  persistRefreshedCredential: vi.fn(),
}));

vi.mock("@/lib/server/firebase-token", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/firebase-token")>()),
  mintIdToken: vi.fn(),
}));

vi.mock("@/lib/server/magick-client", async () => {
  class MagickApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = "MagickApiError";
    }
  }
  return { authMe: vi.fn(), MagickApiError };
});

import { isAuthConfigured } from "@/lib/server/env";
import { getFreshIdToken, getSession, persistRefreshedCredential } from "@/lib/server/session";
import { mintIdToken } from "@/lib/server/firebase-token";
import { authMe, MagickApiError } from "@/lib/server/magick-client";

function fakeSession(data: Record<string, unknown> = {}) {
  return { ...data, save: vi.fn(), destroy: vi.fn() };
}

describe("GET /api/auth/tenants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isAuthConfigured).mockReturnValue(true);
    vi.mocked(getFreshIdToken).mockResolvedValue("tk");
  });

  it("503 when auth not configured", async () => {
    vi.mocked(isAuthConfigured).mockReturnValue(false);
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(503);
  });

  it("401 when the session has no usable credential", async () => {
    vi.mocked(getFreshIdToken).mockResolvedValue(null);
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "not_authenticated" });
    expect(authMe).not.toHaveBeenCalled();
  });

  it("lists the user's tenants live from magick-master with the refreshed token", async () => {
    vi.mocked(getFreshIdToken).mockResolvedValue("fresh-tk");
    vi.mocked(authMe).mockResolvedValue({
      user: { id: "u1" },
      tenants: [
        { id: "t1", name: "Prod", slug: "prod", settings: { anything: true } },
        { id: "t2", name: null, slug: null },
      ],
    } as never);
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      tenants: [{ id: "t1", name: "Prod", slug: "prod" }, { id: "t2" }],
    });
    expect(authMe).toHaveBeenCalledWith("fresh-tk");
  });

  it("serves any number of tenants (the reason they left the cookie)", async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: `t${i}`, name: `Workspace ${i}` }));
    vi.mocked(authMe).mockResolvedValue({ user: { id: "u1" }, tenants: many } as never);
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(200);
    expect((await res.json()).tenants).toHaveLength(200);
    expect(getSession).not.toHaveBeenCalled();
  });

  it("answers [] when upstream sends no tenant list", async () => {
    vi.mocked(authMe).mockResolvedValue({ user: { id: "u1" } } as never);
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    await expect(res.json()).resolves.toEqual({ tenants: [] });
  });

  it("re-mints and retries once on an upstream 401 instead of signing the user out", async () => {
    const session = fakeSession({ refreshToken: "r1" });
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe)
      .mockRejectedValueOnce(new MagickApiError(401, "expired", "http://test/auth/me"))
      .mockResolvedValueOnce({ tenants: [{ id: "t1" }] } as never);
    vi.mocked(mintIdToken).mockResolvedValue({ idToken: "fresh", refreshToken: "r1" } as never);
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ tenants: [{ id: "t1" }] });
    expect(persistRefreshedCredential).toHaveBeenCalled();
    expect(session.destroy).not.toHaveBeenCalled();
  });

  it("401s and clears the session when upstream refuses and nothing can re-mint", async () => {
    const session = fakeSession(); // no refresh token
    vi.mocked(getSession).mockResolvedValue(session as never);
    vi.mocked(authMe).mockRejectedValue(new MagickApiError(401, "unauthorized", "http://test/auth/me"));
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "not_authenticated" });
    expect(session.destroy).toHaveBeenCalled();
  });

  it("passes other upstream statuses through without touching the session", async () => {
    vi.mocked(authMe).mockRejectedValue(new MagickApiError(503, "down", "http://test/auth/me"));
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ error: "tenants_failed" });
    expect(getSession).not.toHaveBeenCalled();
  });

  it("502 on a network fault", async () => {
    vi.mocked(authMe).mockRejectedValue(new Error("network down"));
    const { GET } = await import("@/app/api/auth/tenants/route");
    const res = await GET(new Request("http://localhost/api/auth/tenants"));
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({ error: "tenants_failed" });
  });
});
