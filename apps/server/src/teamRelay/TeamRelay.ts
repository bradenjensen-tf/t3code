/**
 * Team Relay (Labs): this server's Nostr key for the org relay, and the relay's NIP-86 admin API
 * called with it. The key lives in the secret store and never leaves the server; each call is a
 * NIP-98 event over the exact request body. The relay is the only judge of who may do what.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  TeamRelayError,
  TeamRelayIdentity,
  TeamRelayPeople,
  type TeamRelayAdminAction,
  type TeamRelayStatus,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const TEAM_RELAY_KEY_SECRET = "team-relay-nostr-key";
const NIP98_KIND = 27235;
const ADMIN_CONTENT_TYPE = "application/nostr+json+rpc";
const encoder = new TextEncoder();
const isTeamRelayError = Schema.is(TeamRelayError);

export class TeamRelay extends Context.Service<
  TeamRelay,
  {
    readonly status: Effect.Effect<TeamRelayStatus, TeamRelayError>;
    readonly people: Effect.Effect<typeof TeamRelayPeople.Type, TeamRelayError>;
    readonly admin: (action: TeamRelayAdminAction) => Effect.Effect<void, TeamRelayError>;
    readonly rotateKey: Effect.Effect<TeamRelayStatus, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelay") {}

/** The relay answers on its own URL over https (or http for a ws:// dev relay). */
const adminEndpoint = (relayUrl: string) => {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "ws:" || url.protocol === "http:" ? "http:" : "https:";
  return url.toString();
};

/** A signed NIP-98 event for one POST of `body` to the relay. */
const signHttpAuth = (
  secretKey: Uint8Array,
  relayUrl: string,
  body: Uint8Array,
  createdAt: number,
) => {
  const pubkey = bytesToHex(schnorr.getPublicKey(secretKey));
  const tags = [
    ["u", relayUrl],
    ["method", "POST"],
    ["payload", bytesToHex(sha256(body))],
  ];
  const id = bytesToHex(
    sha256(encoder.encode(JSON.stringify([0, pubkey, createdAt, NIP98_KIND, tags, ""]))),
  );
  const sig = bytesToHex(schnorr.sign(id, secretKey));
  return { id, pubkey, created_at: createdAt, kind: NIP98_KIND, tags, content: "", sig };
};

/** The `Authorization` header and exact body bytes for one admin call. */
const signedCall = (
  secretKey: Uint8Array,
  relayUrl: string,
  method: string,
  params: ReadonlyArray<string>,
  createdAt: number,
) => {
  const body = encoder.encode(JSON.stringify({ method, params }));
  const event = signHttpAuth(secretKey, relayUrl, body, createdAt);
  return { body, authorization: `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}` };
};

const adminParams = (
  action: TeamRelayAdminAction,
): { method: string; params: ReadonlyArray<string> } => {
  switch (action._tag) {
    case "addPerson":
      return {
        method: "teamrelay.addperson",
        params: [
          action.email,
          action.displayName,
          action.orgRole,
          ...(action.guestExpiresAt ? [action.guestExpiresAt] : []),
        ],
      };
    case "setRole":
      return { method: "teamrelay.setrole", params: [action.personId, action.orgRole] };
    case "deactivate":
      return { method: "teamrelay.deactivate", params: [action.personId] };
    case "reactivate":
      return { method: "teamrelay.reactivate", params: [action.personId] };
    case "addKey":
      return { method: "teamrelay.addkey", params: [action.personId, action.pubkey] };
    case "revokeKey":
      return {
        method: "banpubkey",
        params: [action.pubkey, ...(action.reason ? [action.reason] : [])],
      };
  }
};

const RelayReply = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});
const decodeRelayReply = Schema.decodeUnknownEffect(RelayReply);
const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodePeople = Schema.decodeUnknownEffect(TeamRelayPeople);

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettingsService;
  const http = yield* HttpClient.HttpClient;

  const failed = (detail: string) => (cause: unknown) =>
    new TeamRelayError({
      reason: "failed",
      detail: `${detail}${cause instanceof Error ? `: ${cause.message}` : ""}`,
    });

  /** The relay URL, or a refusal when the Labs flag is off. */
  const relayUrl = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Settings could not be read")),
    );
    if (!current.teamRelayEnabled)
      return yield* new TeamRelayError({
        reason: "disabled",
        detail: "Team Relay is off in Labs.",
      });
    const url = current.teamRelayUrl.trim();
    return url === "" ? null : url;
  });

  const secretKey = secrets
    .getOrCreateRandom(TEAM_RELAY_KEY_SECRET, 32)
    .pipe(Effect.mapError(failed("The key could not be read")));

  /** One admin call; a refusal carries the relay's own message and HTTP status. */
  const call = Effect.fn("TeamRelay.call")(function* (
    url: string,
    method: string,
    params: ReadonlyArray<string>,
  ) {
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const { body, authorization } = signedCall(key, url, method, params, now);
    const request = HttpClientRequest.post(adminEndpoint(url)).pipe(
      HttpClientRequest.setHeader("authorization", authorization),
      HttpClientRequest.bodyUint8Array(body, ADMIN_CONTENT_TYPE),
    );
    const response = yield* http.execute(request).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(
        (cause) =>
          new TeamRelayError({
            reason: "unreachable",
            detail: `The relay couldn't be reached (${String(cause)}).`,
          }),
      ),
    );
    const reply = yield* response.json.pipe(
      Effect.flatMap(decodeRelayReply),
      Effect.mapError(
        () =>
          new TeamRelayError({
            reason: "unreachable",
            detail: `The relay answered HTTP ${response.status} without a NIP-86 reply.`,
            status: response.status,
          }),
      ),
    );
    if (response.status !== 200) {
      return yield* new TeamRelayError({
        reason: "refused",
        detail: reply.error ?? `HTTP ${response.status}`,
        status: response.status,
      });
    }
    return reply.result;
  });

  const status: Effect.Effect<TeamRelayStatus, TeamRelayError> = Effect.gen(function* () {
    const url = yield* relayUrl;
    if (url === null)
      return {
        url: null,
        pubkey: null,
        state: "not-configured",
        identity: null,
        detail: null,
      } as const;
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    return yield* call(url, "teamrelay.whoami", []).pipe(
      Effect.flatMap(decodeIdentity),
      Effect.map((identity): TeamRelayStatus => ({
        url,
        pubkey,
        state: "connected",
        identity,
        detail: null,
      })),
      Effect.catch((error) => {
        if (isTeamRelayError(error) && error.reason === "refused" && error.status === 403)
          return Effect.succeed<TeamRelayStatus>({
            url,
            pubkey,
            state: "unbound",
            identity: null,
            detail: error.detail,
          });
        const detail = isTeamRelayError(error)
          ? error.detail
          : "The relay's answer was not understood.";
        return Effect.succeed<TeamRelayStatus>({
          url,
          pubkey,
          state: "unreachable",
          identity: null,
          detail,
        });
      }),
    );
  }).pipe(Effect.withSpan("TeamRelay.status"));

  const requireUrl = relayUrl.pipe(
    Effect.filterOrFail(
      (url): url is string => url !== null,
      () => new TeamRelayError({ reason: "not-configured", detail: "Set the relay URL first." }),
    ),
  );

  const people = Effect.gen(function* () {
    const url = yield* requireUrl;
    const result = yield* call(url, "teamrelay.listpeople", []);
    return yield* decodePeople(result).pipe(
      Effect.mapError(failed("The relay's people list was not understood")),
    );
  }).pipe(Effect.withSpan("TeamRelay.people"));

  const admin = Effect.fn("TeamRelay.admin")(function* (action: TeamRelayAdminAction) {
    const url = yield* requireUrl;
    const { method, params } = adminParams(action);
    yield* call(url, method, params);
  });

  const rotateKey = Effect.gen(function* () {
    yield* relayUrl;
    yield* secrets
      .remove(TEAM_RELAY_KEY_SECRET)
      .pipe(Effect.mapError(failed("The old key could not be removed")));
    return yield* status;
  }).pipe(Effect.withSpan("TeamRelay.rotateKey"));

  return TeamRelay.of({ status, people, admin, rotateKey });
});

export const layer = Layer.effect(TeamRelay, make);
