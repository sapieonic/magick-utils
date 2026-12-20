import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/server/magick-client", () => ({ authMe: vi.fn() }));

import { authMe } from "@/lib/server/magick-client";
import { fetchUserTenants, toTenantSummaries } from "@/lib/server/tenants";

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
