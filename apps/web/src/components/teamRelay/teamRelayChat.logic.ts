import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import type {
  TeamRelayChatHistory,
  TeamRelayChatMessage,
  TeamRelayChatPerson,
  TeamRelayConversation,
  TeamRelayThreadActivityEntry,
} from "@t3tools/contracts";

export type TeamRelayTimelineItem =
  | { readonly kind: "message"; readonly id: string; readonly message: TeamRelayChatMessage }
  | {
      readonly kind: "activity";
      readonly id: string;
      readonly entry: TeamRelayThreadActivityEntry;
    };

const PUBKEY = /^[0-9a-f]{64}$/;
const GROUP_ID = /^[a-z0-9_-]{1,64}$/;

/** The `c` search param: `g:<groupId>` or `c:<pubkey>`. */
export function parseConversationKey(key: string | undefined): TeamRelayConversation | null {
  if (!key) return null;
  const value = key.slice(2);
  if (key.startsWith("g:") && GROUP_ID.test(value)) return { _tag: "group", groupId: value };
  if (key.startsWith("c:") && PUBKEY.test(value)) return { _tag: "confidential", peer: value };
  return null;
}

/**
 * History pages (any order) plus what arrived live, as one timeline: the live copy of a message
 * wins (it carries edits), deletions drop messages, and activity is shown once.
 */
export function mergeConversation(
  pages: ReadonlyArray<TeamRelayChatHistory>,
  live: TeamRelayLiveState | null,
): ReadonlyArray<TeamRelayTimelineItem> {
  const messages = new Map<string, TeamRelayChatMessage>();
  const activity = new Map<string, TeamRelayThreadActivityEntry>();
  for (const page of pages) {
    for (const message of page.messages) messages.set(message.id, message);
    for (const entry of page.activity) activity.set(entry.id, entry);
  }
  for (const message of live?.messages ?? []) messages.set(message.id, message);
  for (const entry of live?.activity ?? []) activity.set(entry.id, entry);
  const items: TeamRelayTimelineItem[] = [];
  for (const message of messages.values())
    if (!live?.deleted.has(message.id)) items.push({ kind: "message", id: message.id, message });
  for (const entry of activity.values()) items.push({ kind: "activity", id: entry.id, entry });
  return items.toSorted((a, b) => createdAt(a) - createdAt(b) || a.id.localeCompare(b.id));
}

const createdAt = (item: TeamRelayTimelineItem) =>
  item.kind === "message" ? item.message.createdAt : item.entry.createdAt;

/** Approval requests still waiting, newest state per request. */
export function pendingRequests(items: ReadonlyArray<TeamRelayTimelineItem>) {
  const latest = new Map<string, { requestId: string; kind: string; status: string }>();
  for (const item of items) {
    if (item.kind !== "activity" || item.entry.activity._tag !== "request") continue;
    latest.set(item.entry.activity.requestId, item.entry.activity);
  }
  return [...latest.values()].filter((request) => request.status === "pending");
}

export function displayName(pubkey: string, people: ReadonlyArray<TeamRelayChatPerson>) {
  return people.find((person) => person.pubkey === pubkey)?.displayName ?? pubkey.slice(0, 8);
}

export async function readFileAsBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

export function saveBase64File(name: string, mime: string, dataBase64: string) {
  const binary = atob(dataBase64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
