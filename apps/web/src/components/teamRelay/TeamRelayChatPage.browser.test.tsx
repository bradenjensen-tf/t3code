import {
  EnvironmentId,
  TeamRelayError,
  ThreadId,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayThreadSharing,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { TeamRelayChatPage } from "./TeamRelayChatPage";
import { TeamRelayShareDialogHost } from "./TeamRelayShareDialog";

const environmentId = EnvironmentId.make("laptop");
const ME = "a".repeat(64);
const BOB = "b".repeat(64);

const state = vi.hoisted(() => ({
  overview: null as TeamRelayChatOverview | null,
  history: null as TeamRelayChatHistory | null,
  live: null as unknown,
  sharing: null as TeamRelayThreadSharing | null,
  run: vi.fn(
    async (_value: unknown): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: {},
    }),
  ),
}));

vi.mock("~/state/teamRelay", () => ({
  teamRelayEnvironment: {
    chatOverview: () => "overview",
    chatHistory: () => "history",
    chatLive: () => "live",
    threadSharing: () => "sharing",
    chatAction: {},
    chatHistoryPage: {},
    threadShareAction: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: "overview" | "history" | "live" | "sharing") => ({
    data: state[atom],
    isPending: false,
    error: null,
    failure: null,
    refresh: () => {},
  }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.run }));
vi.mock("./teamRelayAvailability", () => ({
  useTeamRelayChatEnvironmentId: () => "laptop",
}));
vi.mock("./teamRelayShareDialogState", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    teamRelayShareDialogThreadAtom: Atom.make({ environmentId: "laptop", threadId: "thread-1" }),
  };
});

const overview = (patch: Partial<TeamRelayChatOverview> = {}): TeamRelayChatOverview => ({
  me: ME,
  confidentialMode: false,
  channels: [
    {
      groupId: "general",
      name: "general",
      kind: "public",
      member: true,
      members: [ME, BOB],
      lastActivityAt: 1,
    },
    {
      groupId: "dm-1",
      name: "dm",
      kind: "dm",
      member: true,
      members: [ME, BOB],
      lastActivityAt: 1,
    },
  ],
  confidentialPeers: [],
  people: [
    { pubkey: ME, displayName: "Me" },
    { pubkey: BOB, displayName: "Bob" },
  ],
  ...patch,
});

const setup = (extra: Partial<typeof state> = {}) => {
  Object.assign(state, {
    overview: overview(),
    history: {
      messages: [
        {
          id: "m1",
          author: BOB,
          createdAt: 1_765_000_000,
          content: "hello",
          edited: false,
          attachments: [],
        },
      ],
      activity: [],
      hasMore: false,
    },
    live: null,
    sharing: null,
    ...extra,
  });
  state.run.mockReset();
  state.run.mockImplementation(async () => ({ _tag: "Success", value: {} }));
};

const renderAt = (conversation: string) =>
  render(
    <SidebarProvider>
      <TeamRelayChatPage />
    </SidebarProvider>,
    { router: `/?c=${conversation}` },
  );

describe("TeamRelayChatPage", () => {
  it("lists conversations and sends a message only when submitted", async () => {
    setup();
    await using _ = await renderAt("g:general");
    await expect.element(page.getByRole("button", { name: "general" })).toBeVisible();
    await expect.element(page.getByText("hello")).toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Message" }), "hi Bob");
    expect(state.run).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "post", groupId: "general", content: "hi Bob" },
    });
  });

  it("says the org can read a standard DM and hides confidential DMs without confidential mode", async () => {
    setup();
    await using _ = await renderAt("g:dm-1");
    await expect
      .element(page.getByText("Your org can read standard DMs. Retention and legal holds apply."))
      .toBeVisible();
    expect(page.getByRole("combobox", { name: "Confidential message" }).elements()).toHaveLength(0);
  });

  it("marks a confidential DM end-to-end encrypted and sends it as one", async () => {
    setup({
      overview: overview({ confidentialMode: true }),
      history: { messages: [], activity: [], hasMore: false },
    });
    await using _ = await renderAt(`c:${BOB}`);
    await expect.element(page.getByText("End-to-end encrypted")).toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "Confidential message" }))
      .toBeVisible();
    expect(page.getByRole("button", { name: "Attach a file" }).elements()).toHaveLength(0);
    await userEvent.fill(page.getByRole("textbox", { name: "Message" }), "secret");
    await userEvent.click(page.getByRole("button", { name: "Send" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "sendConfidential", peer: BOB, content: "secret" },
    });
  });

  it("shows the relay's refusal in its own words", async () => {
    setup();
    state.run.mockImplementation(async () => ({
      _tag: "Failure",
      cause: Cause.fail(
        new TeamRelayError({
          reason: "refused",
          detail: "guests can message only their channel's members",
        }),
      ),
    }));
    await using _ = await renderAt("g:general");
    await userEvent.fill(page.getByRole("textbox", { name: "Message" }), "hi");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("guests can message only their channel's members");
  });

  it("offers a view-level share no composer, and a prompt-level share prompts the agent", async () => {
    const thread = {
      groupId: "t3-abc",
      name: "Fix the login bug",
      kind: "t3_thread" as const,
      member: true,
      members: [],
      lastActivityAt: 1,
    };
    setup({ overview: overview({ channels: [{ ...thread, level: "view" }] }) });
    {
      await using _ = await renderAt("g:t3-abc");
      await expect
        .element(page.getByText("Your level lets you read this thread only."))
        .toBeVisible();
      expect(page.getByRole("textbox", { name: "Message" }).elements()).toHaveLength(0);
    }
    setup({ overview: overview({ channels: [{ ...thread, level: "prompt" }] }) });
    await using _ = await renderAt("g:t3-abc");
    await userEvent.click(page.getByRole("button", { name: "Comment" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Prompt for the agent" }), "add a test");
    await userEvent.keyboard("{Enter}");
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "threadAction", groupId: "t3-abc", action: "send_prompt", text: "add a test" },
    });
    expect(page.getByRole("button", { name: "Approve" }).elements()).toHaveLength(0);
  });
});

describe("TeamRelayShareDialog", () => {
  it("changes a share's level, revokes it, and warns before giving full access", async () => {
    setup({
      sharing: {
        groupId: "t3-abc",
        shares: [{ subjectType: "person", subjectId: "p-bob", level: "view" }],
        people: [{ personId: "p-bob", displayName: "Bob", level: "view" }],
        candidates: { people: [], groups: [], channels: [{ id: "c-1", name: "launch" }] },
        caps: null,
      },
    });
    await using _ = await render(<TeamRelayShareDialogHost />, { router: false });
    await expect.element(page.getByRole("combobox", { name: "Level for Bob" })).toBeVisible();
    await userEvent.click(page.getByRole("combobox", { name: "Level for Bob" }));
    await userEvent.click(page.getByRole("option", { name: "Prompt" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "share",
        threadId: ThreadId.make("thread-1"),
        subjectType: "person",
        subjectId: "p-bob",
        level: "prompt",
      },
    });
    await userEvent.click(page.getByRole("button", { name: "Revoke" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { _tag: "unshare", threadId: "thread-1", subjectType: "person", subjectId: "p-bob" },
    });
    expect(page.getByText("Full access lets them", { exact: false }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("combobox", { name: "Level", exact: true }));
    await userEvent.click(page.getByRole("option", { name: "Full" }));
    await expect.element(page.getByText("Full access lets them", { exact: false })).toBeVisible();
    await expect
      .element(page.getByText("There's no one of this kind you can share with."))
      .toBeVisible();
    await userEvent.click(page.getByRole("combobox", { name: "Share with" }));
    await userEvent.click(page.getByRole("option", { name: "Channel" }));
    await userEvent.click(page.getByRole("combobox", { name: "Who" }));
    await userEvent.click(page.getByRole("option", { name: "#launch" }));
    await userEvent.click(page.getByRole("button", { name: "Share", exact: true }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        _tag: "share",
        threadId: ThreadId.make("thread-1"),
        subjectType: "channel",
        subjectId: "c-1",
        level: "full",
      },
    });
  });
});
