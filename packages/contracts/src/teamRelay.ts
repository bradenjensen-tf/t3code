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

export const TeamRelayAdminAction = Schema.Union([
  Schema.TaggedStruct("addPerson", {
    email: TrimmedNonEmptyString,
    displayName: TrimmedNonEmptyString,
    orgRole: TeamRelayOrgRole,
    guestExpiresAt: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("setRole", { personId: Schema.String, orgRole: TeamRelayOrgRole }),
  Schema.TaggedStruct("deactivate", { personId: Schema.String }),
  Schema.TaggedStruct("reactivate", { personId: Schema.String }),
  Schema.TaggedStruct("addKey", { personId: Schema.String, pubkey: Pubkey }),
  Schema.TaggedStruct("revokeKey", { pubkey: Pubkey, reason: Schema.optionalKey(Schema.String) }),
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
