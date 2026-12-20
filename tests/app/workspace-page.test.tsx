// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  backendStatus: vi.fn(),
  listTenants: vi.fn(),
  listAccounts: vi.fn(),
  postContext: vi.fn(),
  fetchMe: vi.fn(),
}));
const push = vi.hoisted(() => vi.fn());
const setWorkspace = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => api);
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }) }));
vi.mock("@/lib/store", () => ({ useApp: () => ({ setWorkspace, signOut: vi.fn() }) }));
vi.mock("@/components/Logo", () => ({ Logo: () => null }));

import WorkspacePage from "@/app/workspace/page";

const TENANTS = Array.from({ length: 8 }, (_, i) => ({ id: `tenant-${i}`, name: `Workspace ${i}` }));

beforeEach(() => {
  vi.clearAllMocks();
  api.backendStatus.mockResolvedValue({ backend: true, llm: false });
  api.listTenants.mockResolvedValue(TENANTS);
  api.listAccounts.mockResolvedValue([{ id: "acct-1", name: "Main" }]);
  api.postContext.mockResolvedValue(undefined);
});

describe("workspace picker", () => {
  it("lists every tenant from the live lookup, not from /api/auth/me", async () => {
    const user = userEvent.setup();
    render(<WorkspacePage />);
    await waitFor(() => expect(api.listTenants).toHaveBeenCalled());
    await user.click(screen.getByPlaceholderText("tenant_xxxx"));
    for (const t of TENANTS) expect(await screen.findByText(t.name)).toBeInTheDocument();
    expect(api.fetchMe).not.toHaveBeenCalled();
  });

  it("cascades to the chosen tenant's accounts and opens the workspace", async () => {
    const user = userEvent.setup();
    render(<WorkspacePage />);
    await user.click(screen.getByPlaceholderText("tenant_xxxx"));
    await user.click(await screen.findByText("Workspace 7"));
    await waitFor(() => expect(api.listAccounts).toHaveBeenCalledWith("tenant-7"));
    // A sole account is auto-selected.
    await waitFor(() => expect(screen.getByDisplayValue("acct-1")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /continue/i }));
    await waitFor(() => expect(api.postContext).toHaveBeenCalledWith("tenant-7", "acct-1"));
    expect(setWorkspace).toHaveBeenCalledWith(expect.objectContaining({ name: "Workspace 7", tenant: "tenant-7", account: "acct-1" }));
    expect(push).toHaveBeenCalledWith("/dashboard");
  });

  it("says so, instead of blaming the IDs, when access could not be verified", async () => {
    api.postContext.mockRejectedValue(new Error("tenant_check_failed"));
    const user = userEvent.setup();
    render(<WorkspacePage />);
    await user.click(screen.getByPlaceholderText("tenant_xxxx"));
    await user.click(await screen.findByText("Workspace 2"));
    await waitFor(() => expect(screen.getByDisplayValue("acct-1")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /continue/i }));
    expect(await screen.findByText(/Couldn't confirm your access to tenant-2/)).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it("says 'no workspaces' only when the lookup genuinely returned none", async () => {
    api.listTenants.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<WorkspacePage />);
    await waitFor(() => expect(api.listTenants).toHaveBeenCalled());
    await user.click(screen.getByPlaceholderText("tenant_xxxx"));
    expect(await screen.findByText(/No workspaces found/)).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load your workspaces/)).not.toBeInTheDocument();
  });

  it("shows a failed lookup as 'couldn't load' with Retry, and recovers on retry", async () => {
    // null = the live lookup failed (upstream blip). Rendering that as "No
    // workspaces found" told users they had none and left them typing UUIDs.
    api.listTenants.mockResolvedValueOnce(null).mockResolvedValueOnce(TENANTS);
    const user = userEvent.setup();
    render(<WorkspacePage />);
    await waitFor(() => expect(api.listTenants).toHaveBeenCalledTimes(1));
    await user.click(screen.getByPlaceholderText("tenant_xxxx"));
    expect(await screen.findByText(/Couldn't load your workspaces/)).toBeInTheDocument();
    expect(screen.queryByText(/No workspaces found/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Workspace 0")).toBeInTheDocument();
    expect(api.listTenants).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Couldn't load your workspaces/)).not.toBeInTheDocument();
  });

  it("never calls the live lookup in demo mode", async () => {
    api.backendStatus.mockResolvedValue({ backend: false, llm: false });
    render(<WorkspacePage />);
    await waitFor(() => expect(api.backendStatus).toHaveBeenCalled());
    expect(api.listTenants).not.toHaveBeenCalled();
  });
});
