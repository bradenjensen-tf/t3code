import { EnvironmentId, type TeamRelayPerson, type TeamRelayStatus } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { TeamRelaySettingsPanel } from "./TeamRelaySettings";

const environmentId = EnvironmentId.make("laptop");
const KEY = "a".repeat(64);

const state = vi.hoisted(() => ({
  enabled: true,
  status: null as TeamRelayStatus | null,
  people: [] as TeamRelayPerson[],
  run: vi.fn(async (_value: unknown) => ({ _tag: "Success" as const, value: undefined })),
  update: vi.fn(),
}));

vi.mock("../../state/teamRelay", () => ({
  teamRelayEnvironment: {
    status: () => "status",
    people: () => "people",
    rotateKey: { permissionAtom: () => Atom.make(true) },
    admin: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: string) => ({
    data: atom === "status" ? state.status : state.people,
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./SettingsScopeContext", async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    useSettingsScope: () => ({
      environment: { environmentId, connection: { phase: "connected" } },
    }),
    useOptionalSettingsScope: () => null,
  };
});
vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScopedSettings: () => ({ teamRelayEnabled: state.enabled, teamRelayUrl: "wss://r.test/" }),
  useUpdateScopedSettings: () => state.update,
}));

const person = (
  id: string,
  orgRole: TeamRelayPerson["orgRole"],
  name: string,
): TeamRelayPerson => ({
  id,
  email: `${id}@x.test`,
  displayName: name,
  orgRole,
  status: "active",
  guestExpiresAt: null,
  keys: [{ pubkey: KEY, addedAt: "2026-12-01T00:00:00Z", revokedAt: null }],
});

const connectedAs = (orgRole: TeamRelayPerson["orgRole"]): TeamRelayStatus => ({
  url: "wss://r.test/",
  pubkey: KEY,
  state: "connected",
  identity: { personId: "me", email: "me@x.test", displayName: "Me", orgRole },
  detail: null,
});

describe("TeamRelaySettingsPanel", () => {
  it("says what to do while off in Labs", async () => {
    state.enabled = false;
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Turn it on in Settings → Labs.")).toBeVisible();
    state.enabled = true;
  });

  it("shows an unbound key with nothing for a non-admin to manage", async () => {
    state.status = { ...connectedAs("member"), state: "unbound", identity: null };
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Waiting for an admin")).toBeVisible();
    await expect.element(page.getByText(KEY)).toBeVisible();
    expect(page.getByText("People").elements()).toHaveLength(0);
  });

  it("lets an Admin manage Members but not other Admins or themselves", async () => {
    state.status = connectedAs("admin");
    state.people = [
      person("me", "admin", "Me"),
      person("ann", "admin", "Ann"),
      person("bo", "member", "Bo"),
    ];
    state.run.mockClear();
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("People")).toBeVisible();
    const deactivate = page.getByRole("button", { name: "Deactivate" });
    await expect.element(deactivate.nth(0)).toBeDisabled();
    await expect.element(deactivate.nth(1)).toBeDisabled();
    await expect.element(deactivate.nth(2)).toBeEnabled();
    await expect.element(page.getByText("bo@x.test · 1 active key")).toBeVisible();
    await userEvent.click(deactivate.nth(2));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "deactivate", personId: "bo" },
    });
  });

  it("adds a person once the email and name are filled in", async () => {
    state.status = connectedAs("super_admin");
    state.people = [person("me", "super_admin", "Me")];
    state.run.mockClear();
    await using _ = await render(<TeamRelaySettingsPanel />);
    const add = page.getByRole("button", { name: "Add", exact: true });
    await expect.element(add).toBeDisabled();
    await userEvent.fill(page.getByRole("textbox", { name: "Email" }), "new@x.test");
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New");
    await userEvent.click(add);
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "addPerson", email: "new@x.test", displayName: "New", orgRole: "member" },
    });
  });
});
