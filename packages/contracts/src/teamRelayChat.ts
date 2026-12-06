import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  TeamRelayChannelKind,
  TeamRelayShareSubjectType,
  TeamRelayOrgRole,
  TeamRelayThreadShareLevel,
} from "./teamRelay.ts";

/**
 * Team Relay chat (Labs): channels, DMs and shared T3 threads, read and written by this server
 * with its own key. Clients see decoded messages only; signing, encryption and the relay
 * connection stay on the server.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const EventId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/** A group conversation (channel, standard DM or shared thread), or a confidential DM with one person. */
export const TeamRelayConversation = Schema.Union([
  Schema.TaggedStruct("group", { groupId: GroupId }),
  Schema.TaggedStruct("confidential", { peer: Pubkey }),
]);
export type TeamRelayConversation = typeof TeamRelayConversation.Type;

export const teamRelayConversationKey = (conversation: TeamRelayConversation) =>
  conversation._tag === "group" ? `g:${conversation.groupId}` : `c:${conversation.peer}`;

export const TeamRelayAttachment = Schema.Struct({
  sha256: Sha256,
  name: Schema.String,
  mime: Schema.String,
  size: Schema.Number,
});
export type TeamRelayAttachment = typeof TeamRelayAttachment.Type;

export const TeamRelayChatMessage = Schema.Struct({
  id: Schema.String,
  author: Pubkey,
  /** Seconds since the epoch, as the author's client set it. */
  createdAt: Schema.Number,
  content: Schema.String,
  edited: Schema.Boolean,
  attachments: Schema.Array(TeamRelayAttachment),
});
export type TeamRelayChatMessage = typeof TeamRelayChatMessage.Type;

/** What a T3 host mirrors from a shared thread (kind 4011 content). */
export const TeamRelayThreadActivity = Schema.Union([
  Schema.TaggedStruct("message", {
    messageId: Schema.String,
    role: Schema.Literals(["user", "assistant", "system"]),
    text: Schema.String,
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct("run", { runId: Schema.String, status: Schema.String }),
  Schema.TaggedStruct("request", {
    requestId: Schema.String,
    kind: Schema.String,
    status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
  }),
  /** The host's answer to a collaborator's action, after its own level check. */
  Schema.TaggedStruct("actionResult", {
    actionId: Schema.String,
    outcome: Schema.Literals(["done", "refused", "unsupported"]),
    reason: Schema.optionalKey(Schema.String),
  }),
]);
export type TeamRelayThreadActivity = typeof TeamRelayThreadActivity.Type;

export const TeamRelayThreadActivityEntry = Schema.Struct({
  id: Schema.String,
  author: Pubkey,
  createdAt: Schema.Number,
  activity: TeamRelayThreadActivity,
});
export type TeamRelayThreadActivityEntry = typeof TeamRelayThreadActivityEntry.Type;

export const TeamRelayChatPerson = Schema.Struct({
  pubkey: Pubkey,
  displayName: Schema.String,
});
export type TeamRelayChatPerson = typeof TeamRelayChatPerson.Type;

export const TeamRelayChatChannel = Schema.Struct({
  groupId: GroupId,
  name: Schema.String,
  kind: TeamRelayChannelKind,
  /** Joined (public channels are readable without joining). */
  member: Schema.Boolean,
  members: Schema.Array(Pubkey),
  /** Shared threads only: this person's level, and whether they own it. */
  level: Schema.optionalKey(TeamRelayThreadShareLevel),
  owner: Schema.optionalKey(Schema.Boolean),
  lastActivityAt: Schema.Number,
});
export type TeamRelayChatChannel = typeof TeamRelayChatChannel.Type;

export const TeamRelayChatOverview = Schema.Struct({
  me: Pubkey,
  /** From `teamrelay.mypermissions`; false hides starting confidential DMs. */
  confidentialMode: Schema.Boolean,
  channels: Schema.Array(TeamRelayChatChannel),
  /** People with a confidential conversation, newest first. */
  confidentialPeers: Schema.Array(Schema.Struct({ peer: Pubkey, lastActivityAt: Schema.Number })),
  /** Display names from profiles this person may see. */
  people: Schema.Array(TeamRelayChatPerson),
});
export type TeamRelayChatOverview = typeof TeamRelayChatOverview.Type;

export const TeamRelayChatHistoryInput = Schema.Struct({
  conversation: TeamRelayConversation,
  /** Messages strictly older than this `createdAt`; absent for the newest page. */
  before: Schema.optionalKey(Schema.Number),
});
export type TeamRelayChatHistoryInput = typeof TeamRelayChatHistoryInput.Type;

export const TeamRelayChatHistory = Schema.Struct({
  messages: Schema.Array(TeamRelayChatMessage),
  activity: Schema.Array(TeamRelayThreadActivityEntry),
  hasMore: Schema.Boolean,
});
export type TeamRelayChatHistory = typeof TeamRelayChatHistory.Type;

export const TeamRelayChatSubscribeInput = Schema.Struct({
  /** The conversation on screen gets whole messages; every other one only an activity ping. */
  conversation: Schema.NullOr(TeamRelayConversation),
});
export type TeamRelayChatSubscribeInput = typeof TeamRelayChatSubscribeInput.Type;

export const TeamRelayChatEvent = Schema.Union([
  Schema.TaggedStruct("message", { key: Schema.String, message: TeamRelayChatMessage }),
  Schema.TaggedStruct("activity", { key: Schema.String, entry: TeamRelayThreadActivityEntry }),
  Schema.TaggedStruct("deleted", { key: Schema.String, ids: Schema.Array(Schema.String) }),
  /** Something changed in a conversation not on screen. */
  Schema.TaggedStruct("ping", { key: Schema.String, at: Schema.Number }),
  /** Channels, members or grants changed: refetch the overview. */
  Schema.TaggedStruct("overviewChanged", {}),
]);
export type TeamRelayChatEvent = typeof TeamRelayChatEvent.Type;

/** Thread actions, as in team-relay's `ThreadAction`. */
export const TeamRelayThreadAction = Schema.Literals([
  "view",
  "view_diffs",
  "comment",
  "send_prompt",
  "interrupt",
  "answer_approval",
  "change_settings",
  "manage_sharing",
]);
export type TeamRelayThreadAction = typeof TeamRelayThreadAction.Type;

const SHARE_LEVEL_ORDER: ReadonlyArray<TeamRelayThreadShareLevel> = [
  "view",
  "comment",
  "suggest",
  "prompt",
  "full",
];
const ACTION_MIN_LEVEL: Record<TeamRelayThreadAction, TeamRelayThreadShareLevel> = {
  view: "view",
  view_diffs: "view",
  comment: "comment",
  send_prompt: "prompt",
  interrupt: "prompt",
  answer_approval: "full",
  change_settings: "full",
  manage_sharing: "full",
};
export const teamRelayShareLevelRank = (level: TeamRelayThreadShareLevel) =>
  SHARE_LEVEL_ORDER.indexOf(level);
/** Whether a share at `level` may take `action` directly; the host checks again on receipt. */
export const teamRelayThreadActionAllowed = (
  level: TeamRelayThreadShareLevel,
  action: TeamRelayThreadAction,
) => teamRelayShareLevelRank(level) >= teamRelayShareLevelRank(ACTION_MIN_LEVEL[action]);

/** Largest file this server uploads for a client in one call. */
export const TEAM_RELAY_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export const TeamRelayChatAction = Schema.Union([
  Schema.TaggedStruct("post", {
    groupId: GroupId,
    content: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(TeamRelayAttachment)),
  }),
  Schema.TaggedStruct("edit", {
    groupId: GroupId,
    eventId: EventId,
    content: TrimmedNonEmptyString,
  }),
  Schema.TaggedStruct("delete", { groupId: GroupId, eventId: EventId }),
  Schema.TaggedStruct("join", { groupId: GroupId }),
  Schema.TaggedStruct("leave", { groupId: GroupId }),
  Schema.TaggedStruct("createChannel", {
    name: TrimmedNonEmptyString,
    private: Schema.Boolean,
  }),
  /** A standard DM: the relay can read it, so the org's retention and holds cover it. */
  Schema.TaggedStruct("startDm", { people: Schema.Array(Pubkey) }),
  /** End-to-end encrypted (NIP-17); refused unless this person has confidential mode. */
  Schema.TaggedStruct("sendConfidential", { peer: Pubkey, content: TrimmedNonEmptyString }),
  Schema.TaggedStruct("upload", {
    groupId: GroupId,
    name: TrimmedNonEmptyString,
    mime: Schema.String,
    dataBase64: Schema.String,
  }),
  Schema.TaggedStruct("download", { sha256: Sha256 }),
  /** A collaborator's request to the host of a shared thread (kind 4010). */
  Schema.TaggedStruct("threadAction", {
    groupId: GroupId,
    action: TeamRelayThreadAction,
    text: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
    decision: Schema.optionalKey(Schema.Literals(["accept", "decline"])),
  }),
]);
export type TeamRelayChatAction = typeof TeamRelayChatAction.Type;

export const TeamRelayChatActionResult = Schema.Struct({
  groupId: Schema.optionalKey(GroupId),
  eventId: Schema.optionalKey(Schema.String),
  attachment: Schema.optionalKey(TeamRelayAttachment),
  file: Schema.optionalKey(Schema.Struct({ mime: Schema.String, dataBase64: Schema.String })),
});
export type TeamRelayChatActionResult = typeof TeamRelayChatActionResult.Type;

export const TeamRelayThreadShare = Schema.Struct({
  subjectType: TeamRelayShareSubjectType,
  subjectId: Schema.String,
  level: TeamRelayThreadShareLevel,
});
export type TeamRelayThreadShare = typeof TeamRelayThreadShare.Type;

export const TeamRelayThreadShareInput = Schema.Struct({ threadId: ThreadId });

/** A local thread's sharing, as the relay reports it. `groupId` is null until first shared. */
export const TeamRelayThreadSharing = Schema.Struct({
  groupId: Schema.NullOr(GroupId),
  shares: Schema.Array(TeamRelayThreadShare),
  /** Everyone the shares reach, with their effective level after the org's caps. */
  people: Schema.Array(
    Schema.Struct({
      personId: Schema.String,
      displayName: Schema.NullOr(Schema.String),
      level: TeamRelayThreadShareLevel,
    }),
  ),
  /** Who this person may share the thread with (`teamrelay.sharetargets`). */
  candidates: Schema.Struct({
    people: Schema.Array(Schema.Struct({ id: Schema.String, displayName: Schema.String })),
    groups: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    channels: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  }),
  /** The highest level a share can give each role; null when org settings aren't readable. */
  caps: Schema.NullOr(Schema.Record(TeamRelayOrgRole, TeamRelayThreadShareLevel)),
});
export type TeamRelayThreadSharing = typeof TeamRelayThreadSharing.Type;

export const TeamRelayThreadShareAction = Schema.Union([
  Schema.TaggedStruct("share", {
    threadId: ThreadId,
    subjectType: TeamRelayShareSubjectType,
    subjectId: TrimmedNonEmptyString,
    level: TeamRelayThreadShareLevel,
  }),
  Schema.TaggedStruct("unshare", {
    threadId: ThreadId,
    subjectType: TeamRelayShareSubjectType,
    subjectId: TrimmedNonEmptyString,
  }),
]);
export type TeamRelayThreadShareAction = typeof TeamRelayThreadShareAction.Type;

/** `teamrelay.compliance.directory`: everyone and every channel, for picking hold scope. */
export const TeamRelayComplianceDirectory = Schema.Struct({
  people: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      email: Schema.String,
      displayName: Schema.String,
      orgRole: TeamRelayOrgRole,
      status: Schema.String,
    }),
  ),
  channels: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      groupId: Schema.String,
      name: Schema.String,
      kind: Schema.String,
      archivedAt: Schema.NullOr(Schema.String),
    }),
  ),
});
export type TeamRelayComplianceDirectory = typeof TeamRelayComplianceDirectory.Type;
