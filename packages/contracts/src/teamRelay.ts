import * as Schema from "effect/Schema";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Team Relay (Labs): the org's self-hosted Nostr relay. This server holds the device key and
 * signs the relay's NIP-86 admin calls with it; clients never see the private key.
 */
export const TeamRelayOrgRole = Schema.Literals([
  "super_admin",
  "admin",
  "member",
  "multi_channel_guest",
  "single_channel_guest",
]);
export type TeamRelayOrgRole = typeof TeamRelayOrgRole.Type;

const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

export const TeamRelayIdentity = Schema.Struct({
  personId: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  orgRole: TeamRelayOrgRole,
});
export type TeamRelayIdentity = typeof TeamRelayIdentity.Type;

/** What the relay says this key's person may do beyond their role (`teamrelay.mypermissions`). */
export const TeamRelayPermissions = Schema.Struct({
  confidentialMode: Schema.Boolean,
  complianceOfficer: Schema.Boolean,
  /** How this person invites: directly, by asking an Admin, or not at all. */
  invites: Schema.Literals(["add", "request", "none"]),
});
export type TeamRelayPermissions = typeof TeamRelayPermissions.Type;

export const TeamRelayStatus = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  /** This server's key for the relay; null until a URL is set. */
  pubkey: Schema.NullOr(Pubkey),
  /**
   * not-configured: no URL. unbound: the relay doesn't know this key yet (an admin binds it).
   * connected: the key belongs to `identity`. unreachable: the relay couldn't be asked.
   */
  state: Schema.Literals(["not-configured", "unbound", "connected", "unreachable"]),
  identity: Schema.NullOr(TeamRelayIdentity),
  detail: Schema.NullOr(Schema.String),
  /** Null unless connected, or when the relay doesn't answer `teamrelay.mypermissions`. */
  permissions: Schema.NullOr(TeamRelayPermissions),
  /**
   * The Google ID token nonces for this key: `bind` for `/auth/google`, `stepUp` for a
   * compliance session. Null until there is a key.
   */
  googleNonces: Schema.NullOr(Schema.Struct({ bind: Schema.String, stepUp: Schema.String })),
  /** The compliance session this key opened, while it lasts. */
  complianceSession: Schema.NullOr(Schema.Struct({ expiresAt: Schema.String })),
});
export type TeamRelayStatus = typeof TeamRelayStatus.Type;

export const TeamRelayPerson = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  orgRole: TeamRelayOrgRole,
  status: Schema.Literals(["active", "deactivated"]),
  guestExpiresAt: Schema.NullOr(Schema.String),
  keys: Schema.Array(
    Schema.Struct({
      pubkey: Pubkey,
      addedAt: Schema.String,
      revokedAt: Schema.NullOr(Schema.String),
    }),
  ),
});
export type TeamRelayPerson = typeof TeamRelayPerson.Type;

export const TeamRelayPeople = Schema.Array(TeamRelayPerson);

export const TeamRelayThreadShareLevel = Schema.Literals([
  "view",
  "comment",
  "suggest",
  "prompt",
  "full",
]);
export type TeamRelayThreadShareLevel = typeof TeamRelayThreadShareLevel.Type;

export const TeamRelayOrgSettings = Schema.Struct({
  membersCanCreateChannels: Schema.Boolean,
  /** False makes a Member's invites requests an Admin decides. */
  membersCanInvite: Schema.Boolean,
  guestsEnabled: Schema.Boolean,
  confidentialModeEnabled: Schema.Boolean,
  threadShareCaps: Schema.Record(TeamRelayOrgRole, TeamRelayThreadShareLevel),
});
export type TeamRelayOrgSettings = typeof TeamRelayOrgSettings.Type;

export const TeamRelayOrgSettingsPatch = Schema.Struct({
  membersCanCreateChannels: Schema.optionalKey(Schema.Boolean),
  membersCanInvite: Schema.optionalKey(Schema.Boolean),
  guestsEnabled: Schema.optionalKey(Schema.Boolean),
  confidentialModeEnabled: Schema.optionalKey(Schema.Boolean),
  threadShareCaps: Schema.optionalKey(
    Schema.Struct({
      super_admin: Schema.optionalKey(TeamRelayThreadShareLevel),
      admin: Schema.optionalKey(TeamRelayThreadShareLevel),
      member: Schema.optionalKey(TeamRelayThreadShareLevel),
      multi_channel_guest: Schema.optionalKey(TeamRelayThreadShareLevel),
      single_channel_guest: Schema.optionalKey(TeamRelayThreadShareLevel),
    }),
  ),
});
export type TeamRelayOrgSettingsPatch = typeof TeamRelayOrgSettingsPatch.Type;

export const TeamRelayGroup = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  createdAt: Schema.String,
  memberIds: Schema.Array(Schema.String),
});
export type TeamRelayGroup = typeof TeamRelayGroup.Type;

export const TeamRelayGrantSubjectType = Schema.Literals(["person", "group"]);
export type TeamRelayGrantSubjectType = typeof TeamRelayGrantSubjectType.Type;

/** Open grants; `grantedBy` is a person id, or `cli:<operator>`. */
export const TeamRelayGrants = Schema.Struct({
  confidential: Schema.Array(
    Schema.Struct({
      subjectType: TeamRelayGrantSubjectType,
      subjectId: Schema.String,
      grantedBy: Schema.String,
      grantedAt: Schema.String,
    }),
  ),
  compliance: Schema.Array(
    Schema.Struct({ personId: Schema.String, grantedBy: Schema.String, grantedAt: Schema.String }),
  ),
});
export type TeamRelayGrants = typeof TeamRelayGrants.Type;

export const TeamRelayInviteRequest = Schema.Struct({
  id: Schema.String,
  requestedBy: Schema.String,
  email: Schema.String,
  displayName: Schema.String,
  orgRole: TeamRelayOrgRole,
  guestExpiresAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type TeamRelayInviteRequest = typeof TeamRelayInviteRequest.Type;

export const TeamRelayRetentionScope = Schema.Literals(["org", "channel_kind", "channel"]);
export type TeamRelayRetentionScope = typeof TeamRelayRetentionScope.Type;

export const TeamRelayChannelKind = Schema.Literals(["public", "private", "dm", "t3_thread"]);
export type TeamRelayChannelKind = typeof TeamRelayChannelKind.Type;

/** A current retention policy; `keepDays` null keeps forever. `target` is empty for the org. */
export const TeamRelayRetentionPolicy = Schema.Struct({
  scope: TeamRelayRetentionScope,
  target: Schema.String,
  keepDays: Schema.NullOr(Schema.Number),
  setBy: Schema.String,
  setAt: Schema.String,
});
export type TeamRelayRetentionPolicy = typeof TeamRelayRetentionPolicy.Type;

export const TeamRelayShareSubjectType = Schema.Literals(["person", "group", "channel"]);
export type TeamRelayShareSubjectType = typeof TeamRelayShareSubjectType.Type;

/** An open full-access share: Admins see every one, since full access runs code on the owner's machine. */
export const TeamRelayFullAccessShare = Schema.Struct({
  thread: Schema.String,
  ownerId: Schema.String,
  subjectType: TeamRelayShareSubjectType,
  subjectId: Schema.String,
  grantedBy: Schema.String,
  grantedAt: Schema.String,
});
export type TeamRelayFullAccessShare = typeof TeamRelayFullAccessShare.Type;

/** Everything a relay Admin sees in org admin, read in one go. */
export const TeamRelayOrg = Schema.Struct({
  settings: TeamRelayOrgSettings,
  groups: Schema.Array(TeamRelayGroup),
  grants: TeamRelayGrants,
  inviteRequests: Schema.Array(TeamRelayInviteRequest),
  retention: Schema.Array(TeamRelayRetentionPolicy),
  fullAccessShares: Schema.Array(TeamRelayFullAccessShare),
});
export type TeamRelayOrg = typeof TeamRelayOrg.Type;

/** Dates are ISO 8601 date-times on the relay's `received_at`. */
export const TeamRelayHoldSpec = Schema.Struct({
  caseId: TrimmedNonEmptyString,
  name: Schema.optionalKey(Schema.String),
  custodians: Schema.optionalKey(Schema.Array(Schema.String)),
  channels: Schema.optionalKey(Schema.Array(Schema.String)),
  query: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
});
export type TeamRelayHoldSpec = typeof TeamRelayHoldSpec.Type;

/** One version of a legal hold. Holds are never edited; each change is a new version. */
export const TeamRelayHold = Schema.Struct({
  id: Schema.String,
  version: Schema.Number,
  caseId: Schema.String,
  name: Schema.String,
  custodians: Schema.Array(Schema.String),
  channels: Schema.Array(Schema.String),
  query: Schema.NullOr(Schema.String),
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "released"]),
  createdBy: Schema.String,
  createdAt: Schema.String,
});
export type TeamRelayHold = typeof TeamRelayHold.Type;

export const TeamRelayHolds = Schema.Array(TeamRelayHold);

export const TeamRelaySearchFilters = Schema.Struct({
  custodians: Schema.optionalKey(Schema.Array(Schema.String)),
  channels: Schema.optionalKey(Schema.Array(Schema.String)),
  from: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(Schema.String),
  kinds: Schema.optionalKey(Schema.Array(Schema.Number)),
  text: Schema.optionalKey(Schema.String),
});
export type TeamRelaySearchFilters = typeof TeamRelaySearchFilters.Type;

/** A stored event as compliance search returns it, deleted and replaced versions included. */
export const TeamRelayFoundEvent = Schema.Struct({
  event: Schema.Struct({
    id: Schema.String,
    pubkey: Schema.String,
    created_at: Schema.Number,
    kind: Schema.Number,
    tags: Schema.Array(Schema.Array(Schema.String)),
    content: Schema.String,
    sig: Schema.String,
  }),
  receivedAt: Schema.String,
  hiddenAt: Schema.NullOr(Schema.String),
  supersededBy: Schema.NullOr(Schema.String),
  channel: Schema.NullOr(
    Schema.Struct({ id: Schema.String, groupId: Schema.String, kind: Schema.String }),
  ),
});
export type TeamRelayFoundEvent = typeof TeamRelayFoundEvent.Type;

/** A case export: the manifest's SHA-256 and each file, base64. */
export const TeamRelayExport = Schema.Struct({
  manifestSha256: Schema.String,
  events: Schema.Number,
  files: Schema.Record(Schema.String, Schema.String),
});
export type TeamRelayExport = typeof TeamRelayExport.Type;

/** Compliance calls that answer with data. Each needs an open compliance session. */
export const TeamRelayComplianceAction = Schema.Union([
  Schema.TaggedStruct("holdHistory", { holdId: Schema.String }),
  Schema.TaggedStruct("search", { filters: TeamRelaySearchFilters }),
  Schema.TaggedStruct("export", { caseId: TrimmedNonEmptyString, filters: TeamRelaySearchFilters }),
]);
export type TeamRelayComplianceAction = typeof TeamRelayComplianceAction.Type;

export const TeamRelayComplianceResult = Schema.Union([
  Schema.TaggedStruct("holdHistory", { versions: TeamRelayHolds }),
  Schema.TaggedStruct("search", { events: Schema.Array(TeamRelayFoundEvent) }),
  Schema.TaggedStruct("export", { export: TeamRelayExport }),
]);
export type TeamRelayComplianceResult = typeof TeamRelayComplianceResult.Type;

const InviteFields = {
  email: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  orgRole: TeamRelayOrgRole,
  guestExpiresAt: Schema.optionalKey(Schema.String),
};

export const TeamRelayAdminAction = Schema.Union([
  Schema.TaggedStruct("addPerson", InviteFields),
  Schema.TaggedStruct("setRole", { personId: Schema.String, orgRole: TeamRelayOrgRole }),
  Schema.TaggedStruct("deactivate", { personId: Schema.String }),
  Schema.TaggedStruct("reactivate", { personId: Schema.String }),
  Schema.TaggedStruct("addKey", { personId: Schema.String, pubkey: Pubkey }),
  Schema.TaggedStruct("revokeKey", { pubkey: Pubkey, reason: Schema.optionalKey(Schema.String) }),
  /** Binds this server's key with a Google ID token whose nonce is `googleNonces.bind`. */
  Schema.TaggedStruct("bindGoogle", { idToken: TrimmedNonEmptyString }),
  Schema.TaggedStruct("requestInvite", InviteFields),
  Schema.TaggedStruct("decideInvite", {
    requestId: Schema.String,
    decision: Schema.Literals(["approve", "decline"]),
  }),
  Schema.TaggedStruct("setOrgSettings", { patch: TeamRelayOrgSettingsPatch }),
  Schema.TaggedStruct("createGroup", { name: TrimmedNonEmptyString }),
  Schema.TaggedStruct("archiveGroup", { groupId: Schema.String }),
  Schema.TaggedStruct("addGroupMember", { groupId: Schema.String, personId: Schema.String }),
  Schema.TaggedStruct("removeGroupMember", { groupId: Schema.String, personId: Schema.String }),
  Schema.TaggedStruct("grantConfidential", {
    subjectType: TeamRelayGrantSubjectType,
    subjectId: Schema.String,
  }),
  Schema.TaggedStruct("revokeConfidential", {
    subjectType: TeamRelayGrantSubjectType,
    subjectId: Schema.String,
  }),
  Schema.TaggedStruct("grantCompliance", { personId: Schema.String }),
  Schema.TaggedStruct("revokeCompliance", { personId: Schema.String }),
  Schema.TaggedStruct("setRetention", {
    scope: TeamRelayRetentionScope,
    target: Schema.String,
    keepDays: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  /** Opens a compliance session with a Google ID token whose nonce is `googleNonces.stepUp`. */
  Schema.TaggedStruct("startComplianceSession", { idToken: TrimmedNonEmptyString }),
  Schema.TaggedStruct("endComplianceSession", {}),
  Schema.TaggedStruct("createHold", { hold: TeamRelayHoldSpec }),
  Schema.TaggedStruct("releaseHold", { holdId: Schema.String }),
]);
export type TeamRelayAdminAction = typeof TeamRelayAdminAction.Type;

export class TeamRelayError extends Schema.TaggedError<TeamRelayError>()(
  "TeamRelayError",
  {
    /** disabled: the Labs flag is off. refused: the relay said no (detail says why). */
    reason: Schema.Literals(["disabled", "not-configured", "refused", "unreachable", "failed"]),
    detail: TrimmedNonEmptyString,
    status: Schema.optionalKey(Schema.Number),
  },
  // Not 502: Cloudflare, in front of T3 Connect, swaps an origin 502 for its own page.
  { httpApiStatus: 503 },
) {
  [HttpServerRespondable.symbol]() {
    return HttpServerResponse.schemaJson(TeamRelayError)(this, { status: 503 });
  }

  override get message(): string {
    return `Team Relay: ${this.detail}`;
  }
}
