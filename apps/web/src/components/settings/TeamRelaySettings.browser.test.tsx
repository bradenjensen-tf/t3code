import {
  EnvironmentId,
  TeamRelayError,
  type TeamRelayComplianceDirectory,
  type TeamRelayHold,
  type TeamRelayOrg,
  type TeamRelayPerson,
  type TeamRelayStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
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
  googleClientId: "",
  status: null as TeamRelayStatus | null,
  people: [] as TeamRelayPerson[],
  org: null as TeamRelayOrg | null,
  holds: [] as TeamRelayHold[],
  directory: null as TeamRelayComplianceDirectory | null,
  run: vi.fn(
    async (_value: unknown): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: undefined,
    }),
  ),
  update: vi.fn(),
}));

vi.mock("../../state/teamRelay", () => ({
  teamRelayEnvironment: {
    status: () => "status",
    people: () => "people",
    org: () => "org",
    holds: () => "holds",
    complianceDirectory: () => "directory",
    rotateKey: { permissionAtom: () => Atom.make(true) },
    admin: { permissionAtom: () => Atom.make(true) },
    compliance: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: "status" | "people" | "org" | "holds" | "directory") => ({
    data: state[atom],
    isPending: false,
    error: null,
    refresh: () => {},
  }),
}));
// Google's script can't load in tests; its button hands back a token.
vi.mock("./TeamRelayGoogleSignIn", () => ({
  googleSignInSupported: () => true,
  GoogleSignInButton: ({ nonce, onToken }: { nonce: string; onToken: (token: string) => void }) => (
    <button type="button" onClick={() => onToken(`token-for-${nonce}`)}>
      Google
    </button>
  ),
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
  useScopedSettings: () => ({
    teamRelayEnabled: state.enabled,
    teamRelayUrl: "wss://r.test/",
    teamRelayGoogleClientId: state.googleClientId,
  }),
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

const connectedAs = (
  orgRole: TeamRelayPerson["orgRole"],
  permissions: Partial<NonNullable<TeamRelayStatus["permissions"]>> = {},
): TeamRelayStatus => ({
  url: "wss://r.test/",
  pubkey: KEY,
  state: "connected",
  identity: { personId: "me", email: "me@x.test", displayName: "Me", orgRole },
  detail: null,
  permissions: {
    confidentialMode: false,
    complianceOfficer: false,
    invites: orgRole === "member" ? "request" : "add",
    ...permissions,
  },
  googleNonces: { bind: "bind-nonce", stepUp: "step-up-nonce" },
  complianceSession: null,
});

const ORG: TeamRelayOrg = {
  settings: {
    membersCanCreateChannels: true,
    membersCanInvite: false,
    guestsEnabled: true,
    confidentialModeEnabled: true,
    threadShareCaps: {
      super_admin: "full",
      admin: "full",
      member: "full",
      multi_channel_guest: "view",
      single_channel_guest: "view",
    },
  },
  groups: [{ id: "g1", name: "Legal", createdAt: "2026-12-01T00:00:00Z", memberIds: ["bo"] }],
  grants: { confidential: [], compliance: [] },
  inviteRequests: [
    {
      id: "q1",
      requestedBy: "bo",
      email: "cy@x.test",
      displayName: "Cy",
      orgRole: "member",
      guestExpiresAt: null,
      createdAt: "2026-12-02T00:00:00Z",
    },
  ],
  retention: [],
  fullAccessShares: [
    {
      thread: "t3-abc",
      ownerId: "p-bob",
      subjectType: "person",
      subjectId: "p-ann",
      grantedBy: "p-bob",
      grantedAt: "2026-12-04T00:00:00Z",
    },
  ],
};

const HOLD: TeamRelayHold = {
  id: "h1",
  version: 1,
  caseId: "C-7",
  name: "",
  custodians: ["bo"],
  channels: [],
  query: null,
  from: null,
  to: null,
  status: "active",
  createdBy: "me",
  createdAt: "2026-12-03T00:00:00Z",
};

const setup = (status: TeamRelayStatus, extra: Partial<typeof state> = {}) => {
  Object.assign(state, {
    enabled: true,
    googleClientId: "client.apps.googleusercontent.com",
    status,
    people: [],
    org: null,
    holds: [],
    directory: null,
    ...extra,
  });
  state.run.mockReset();
  state.run.mockImplementation(async () => ({ _tag: "Success", value: undefined }));
};

describe("TeamRelaySettingsPanel", () => {
  it("says what to do while off in Labs", async () => {
    state.enabled = false;
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Turn it on in Settings → Labs.")).toBeVisible();
    state.enabled = true;
  });

  it("shows an unbound key with nothing for a non-admin to manage", async () => {
    setup({ ...connectedAs("member"), state: "unbound", identity: null, permissions: null });
    state.googleClientId = "";
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Waiting for an admin")).toBeVisible();
    await expect.element(page.getByText(KEY)).toBeVisible();
    expect(page.getByText("People").elements()).toHaveLength(0);
    expect(page.getByText("Sign in with Google").elements()).toHaveLength(0);
  });

  it("binds an unbound key with Google sign-in, using the key's bind nonce", async () => {
    setup({ ...connectedAs("member"), state: "unbound", identity: null, permissions: null });
    await using _ = await render(<TeamRelaySettingsPanel />);
    await userEvent.click(page.getByRole("button", { name: "Google" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "bindGoogle", idToken: "token-for-bind-nonce" },
    });
  });

  it("offers a Member whose invites are by request a request, not Add", async () => {
    setup(connectedAs("member"));
    await using _ = await render(<TeamRelaySettingsPanel />);
    expect(page.getByRole("button", { name: "Add", exact: true }).elements()).toHaveLength(0);
    await userEvent.fill(page.getByRole("textbox", { name: "Email" }), "new@x.test");
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "New");
    await userEvent.click(page.getByRole("button", { name: "Request invite" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "requestInvite", email: "new@x.test", displayName: "New", orgRole: "member" },
    });
    await expect.element(page.getByText("Request sent.", { exact: false })).toBeVisible();
  });

  it("shows an Admin org settings read-only and lets them decide invite requests", async () => {
    setup(connectedAs("admin"), {
      people: [person("me", "admin", "Me"), person("bo", "member", "Bo")],
      org: ORG,
    });
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Only Super Admins can change these.")).toBeVisible();
    await expect.element(page.getByRole("switch", { name: "Guests" })).toBeDisabled();
    await expect.element(page.getByText("cy@x.test · Member · asked by Bo")).toBeVisible();
    expect(page.getByText("Compliance Officers").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Approve" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "decideInvite", requestId: "q1", decision: "approve" },
    });
    await userEvent.click(page.getByRole("button", { name: "Remove Bo" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "removeGroupMember", groupId: "g1", personId: "bo" },
    });
  });

  it("lets a Super Admin change org settings and see Compliance Officers", async () => {
    setup(connectedAs("super_admin"), { people: [person("me", "super_admin", "Me")], org: ORG });
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Compliance Officers")).toBeVisible();
    await userEvent.click(page.getByRole("switch", { name: "Guests" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "setOrgSettings", patch: { guestsEnabled: false } },
    });
    // Not an officer: no compliance session to start.
    expect(page.getByText("Start a compliance session").elements()).toHaveLength(0);
  });

  it("starts a compliance session with the step-up nonce", async () => {
    setup(connectedAs("member", { complianceOfficer: true, invites: "none" }));
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Start a compliance session")).toBeVisible();
    expect(page.getByText("Legal holds").elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Google" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "startComplianceSession", idToken: "token-for-step-up-nonce" },
    });
  });

  it("in a session, releases holds, searches, and explains a refused export", async () => {
    setup(
      {
        ...connectedAs("member", { complianceOfficer: true, invites: "none" }),
        complianceSession: { expiresAt: "2026-12-05T23:00:00Z" },
      },
      { holds: [HOLD] },
    );
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Version 1 · bo")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Release" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "releaseHold", holdId: "h1" },
    });

    state.run.mockImplementation(async () => ({
      _tag: "Success",
      value: {
        _tag: "search",
        events: [
          {
            event: {
              id: "e1",
              pubkey: KEY,
              created_at: 1,
              kind: 9,
              tags: [],
              content: "the memo",
              sig: "s",
            },
            receivedAt: "2026-12-04T00:00:00Z",
            hiddenAt: "2026-12-04T01:00:00Z",
            supersededBy: null,
            channel: null,
          },
        ],
      },
    }));
    await userEvent.fill(page.getByRole("textbox", { name: "Text", exact: true }), "memo");
    await userEvent.click(page.getByRole("button", { name: "Search" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "search", filters: { text: "memo" } },
    });
    await expect.element(page.getByText("the memo")).toBeVisible();
    await expect.element(page.getByText("Deleted")).toBeVisible();

    state.run.mockImplementation(async () => ({
      _tag: "Failure",
      cause: Cause.fail(
        new TeamRelayError({
          reason: "refused",
          status: 403,
          detail: "exports are off (EDISCOVERY_EXPORT)",
        }),
      ),
    }));
    await userEvent.fill(page.getByRole("textbox", { name: "Export case ID" }), "C-7");
    await userEvent.click(page.getByRole("button", { name: "Export" }));
    await expect.element(page.getByText("Export refused")).toBeVisible();
  });

  it("lets an officer pick custodians and channels from the directory instead of typing IDs", async () => {
    setup(
      {
        ...connectedAs("member"),
        permissions: { confidentialMode: false, complianceOfficer: true, invites: "none" },
        complianceSession: { expiresAt: "2026-12-05T23:00:00Z" },
      },
      {
        directory: {
          people: [
            {
              id: "p-ann",
              email: "ann@x.test",
              displayName: "Ann",
              orgRole: "member",
              status: "active",
            },
          ],
          channels: [
            { id: "c-gen", groupId: "general", name: "general", kind: "public", archivedAt: null },
          ],
        },
      },
    );
    await using _ = await render(<TeamRelaySettingsPanel />);
    expect(page.getByRole("textbox", { name: "Channel ID" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("combobox", { name: "Add custodian" }).first());
    await userEvent.click(page.getByRole("option", { name: "Ann" }));
    await userEvent.click(page.getByRole("combobox", { name: "Add channel" }).first());
    await userEvent.click(page.getByRole("option", { name: "#general" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Case ID" }), "C-9");
    await userEvent.click(page.getByRole("button", { name: "Place hold" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "createHold",
        hold: { caseId: "C-9", custodians: ["p-ann"], channels: ["c-gen"] },
      },
    });
  });

  it("lists full-access thread shares for an Admin", async () => {
    setup(connectedAs("admin"), {
      people: [
        person("me", "admin", "Me"),
        person("p-bob", "member", "Bob"),
        person("p-ann", "member", "Ann"),
      ],
      org: ORG,
    });
    await using _ = await render(<TeamRelaySettingsPanel />);
    await expect.element(page.getByText("Full-access thread shares")).toBeVisible();
    await expect
      .element(page.getByText("Bob's thread · shared by Bob", { exact: false }))
      .toBeVisible();
  });

  it("lets an Admin manage Members but not other Admins or themselves", async () => {
    setup(connectedAs("admin"), {
      people: [
        person("me", "admin", "Me"),
        person("ann", "admin", "Ann"),
        person("bo", "member", "Bo"),
      ],
      org: { ...ORG, groups: [], inviteRequests: [] },
    });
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
    setup(connectedAs("super_admin"), {
      people: [person("me", "super_admin", "Me")],
      org: { ...ORG, groups: [], inviteRequests: [] },
    });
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
