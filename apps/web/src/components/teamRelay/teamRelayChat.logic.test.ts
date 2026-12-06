import { describe, expect, it } from "vite-plus/test";

import { mergeConversation, parseConversationKey, pendingRequests } from "./teamRelayChat.logic";

const ALICE = "a".repeat(64);
const message = (id: string, createdAt: number, content = id) => ({
  id,
  author: ALICE,
  createdAt,
  content,
  edited: false,
  attachments: [],
});

describe("parseConversationKey", () => {
  it("reads group and confidential keys and refuses anything else", () => {
    expect(parseConversationKey("g:general")).toEqual({ _tag: "group", groupId: "general" });
    expect(parseConversationKey(`c:${ALICE}`)).toEqual({ _tag: "confidential", peer: ALICE });
    expect(parseConversationKey("c:nope")).toBeNull();
    expect(parseConversationKey("g:Bad Name")).toBeNull();
    expect(parseConversationKey(undefined)).toBeNull();
  });
});

describe("mergeConversation", () => {
  it("orders pages and live messages by time, takes live edits and drops deletions", () => {
    const older = { messages: [message("m1", 1)], activity: [], hasMore: false };
    const newest = { messages: [message("m2", 2), message("m3", 3)], activity: [], hasMore: true };
    const live = {
      messages: [{ ...message("m2", 2, "edited"), edited: true }, message("m4", 4)],
      deleted: new Set(["m3"]),
      activity: [],
      pings: {},
    };
    const items = mergeConversation([newest, older], live);
    expect(items.map((item) => item.id)).toEqual(["m1", "m2", "m4"]);
    expect(items[1]).toMatchObject({ message: { content: "edited", edited: true } });
  });

  it("keeps only requests whose newest state is pending", () => {
    const request = (id: string, createdAt: number, status: "pending" | "resolved") => ({
      id,
      author: ALICE,
      createdAt,
      activity: { _tag: "request" as const, requestId: "r1", kind: "approval", status },
    });
    const pending = mergeConversation(
      [{ messages: [], activity: [request("e1", 1, "pending")], hasMore: false }],
      null,
    );
    expect(pendingRequests(pending).map((r) => r.requestId)).toEqual(["r1"]);
    const resolved = mergeConversation(
      [
        {
          messages: [],
          activity: [request("e1", 1, "pending"), request("e2", 2, "resolved")],
          hasMore: false,
        },
      ],
      null,
    );
    expect(pendingRequests(resolved)).toEqual([]);
  });
});
