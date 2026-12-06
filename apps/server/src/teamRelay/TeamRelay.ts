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
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  TeamRelayComplianceDirectory,
  TeamRelayError,
  TeamRelayExport,
  TeamRelayFullAccessShare,
  TeamRelayFoundEvent,
  TeamRelayGrants,
  TeamRelayGroup,
  TeamRelayHolds,
  TeamRelayIdentity,
  TeamRelayInviteRequest,
  TeamRelayOrgSettings,
  TeamRelayPeople,
  TeamRelayRetentionPolicy,
  type TeamRelayAdminAction,
  type TeamRelayComplianceAction,
  type TeamRelayComplianceResult,
  type TeamRelayOrg,
  type TeamRelayStatus,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";

const TEAM_RELAY_KEY_SECRET = "team-relay-nostr-key";
const NIP98_KIND = 27235;
const ADMIN_CONTENT_TYPE = "application/nostr+json+rpc";
const GOOGLE_SIGN_IN_PATH = "/auth/google";
const encoder = new TextEncoder();
const isTeamRelayError = Schema.is(TeamRelayError);

/** Signs Team Relay calls; only Team Relay services on this server hold one. */
export interface TeamRelayCredentials {
  readonly url: string;
  readonly secretKey: Uint8Array;
  readonly pubkey: string;
}

export class TeamRelay extends Context.Service<
  TeamRelay,
  {
    readonly complianceDirectory: Effect.Effect<TeamRelayComplianceDirectory, TeamRelayError>;
    /** The relay URL and this server's person key; refuses while off or unset. */
    readonly credentials: Effect.Effect<TeamRelayCredentials, TeamRelayError>;
    /** One NIP-86 call signed with `secretKey` (this server's person key unless given). */
    readonly call: (
      method: string,
      params: ReadonlyArray<unknown>,
      secretKey?: Uint8Array,
    ) => Effect.Effect<unknown, TeamRelayError>;
    readonly myPermissions: Effect.Effect<RelayPermissions, TeamRelayError>;
    /** The relay's own pubkey from its NIP-11 document; hosts pin it to check grants. */
    readonly relayPubkey: Effect.Effect<string, TeamRelayError>;
    readonly blossomUpload: (input: {
      readonly groupId: string;
      readonly bytes: Uint8Array;
      readonly mime: string;
    }) => Effect.Effect<{ readonly sha256: string; readonly size: number }, TeamRelayError>;
    readonly blossomDownload: (
      sha256: string,
    ) => Effect.Effect<{ readonly mime: string; readonly bytes: Uint8Array }, TeamRelayError>;
    readonly status: Effect.Effect<TeamRelayStatus, TeamRelayError>;
    readonly people: Effect.Effect<typeof TeamRelayPeople.Type, TeamRelayError>;
    readonly admin: (action: TeamRelayAdminAction) => Effect.Effect<void, TeamRelayError>;
    readonly rotateKey: Effect.Effect<TeamRelayStatus, TeamRelayError>;
    readonly org: Effect.Effect<TeamRelayOrg, TeamRelayError>;
    readonly holds: Effect.Effect<typeof TeamRelayHolds.Type, TeamRelayError>;
    readonly compliance: (
      action: TeamRelayComplianceAction,
    ) => Effect.Effect<TeamRelayComplianceResult, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelay") {}

/** The relay answers on its own URL over https (or http for a ws:// dev relay). */
const adminEndpoint = (relayUrl: string) => {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "ws:" || url.protocol === "http:" ? "http:" : "https:";
  return url.toString();
};

/** The relay's Google sign-in endpoint, at the root of its https form. */
const googleSignInEndpoint = (relayUrl: string) =>
  new URL(GOOGLE_SIGN_IN_PATH, adminEndpoint(relayUrl)).toString();

const hexSha256 = (text: string) => bytesToHex(sha256(encoder.encode(text)));

/** The ID token nonces the relay expects for this key (team-relay `bindNonce` / `stepUpNonce`). */
const googleNonces = (pubkey: string) => ({
  bind: hexSha256(`team-relay-bind:${pubkey}`),
  stepUp: hexSha256(`team-relay-stepup:${pubkey}`),
});

const nostrAuthorization = (event: object) =>
  `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;

/** A signed NIP-98 event for one POST of `body` to `u`. */
const signHttpAuth = (secretKey: Uint8Array, u: string, body: Uint8Array, createdAt: number) => {
  const pubkey = bytesToHex(schnorr.getPublicKey(secretKey));
  const tags = [
    ["u", u],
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
  params: ReadonlyArray<unknown>,
  createdAt: number,
) => {
  const body = encoder.encode(JSON.stringify({ method, params }));
  const event = signHttpAuth(secretKey, relayUrl, body, createdAt);
  return { body, authorization: nostrAuthorization(event) };
};

const signedBind = (
  secretKey: Uint8Array,
  endpoint: string,
  idToken: string,
  createdAt: number,
) => {
  const body = encoder.encode(JSON.stringify({ idToken }));
  return {
    body,
    authorization: nostrAuthorization(signHttpAuth(secretKey, endpoint, body, createdAt)),
  };
};

type RelayCall = { readonly method: string; readonly params: ReadonlyArray<unknown> };

const inviteParams = (action: {
  readonly email: string;
  readonly displayName: string;
  readonly orgRole: string;
  readonly guestExpiresAt?: string;
}) => [
  action.email,
  action.displayName,
  action.orgRole,
  ...(action.guestExpiresAt ? [action.guestExpiresAt] : []),
];

/** Admin actions that are one plain NIP-86 call; the rest need this service's own handling. */
const adminParams = (
  action: Exclude<
    TeamRelayAdminAction,
    { readonly _tag: "bindGoogle" | "startComplianceSession" | "endComplianceSession" }
  >,
): RelayCall => {
  switch (action._tag) {
    case "addPerson":
      return { method: "teamrelay.addperson", params: inviteParams(action) };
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
    case "requestInvite":
      return { method: "teamrelay.requestinvite", params: inviteParams(action) };
    case "decideInvite":
      return { method: "teamrelay.decideinvite", params: [action.requestId, action.decision] };
    case "setOrgSettings":
      return { method: "teamrelay.setorgsettings", params: [action.patch] };
    case "createGroup":
      return { method: "teamrelay.creategroup", params: [action.name] };
    case "archiveGroup":
      return { method: "teamrelay.archivegroup", params: [action.groupId] };
    case "addGroupMember":
      return { method: "teamrelay.addgroupmember", params: [action.groupId, action.personId] };
    case "removeGroupMember":
      return { method: "teamrelay.removegroupmember", params: [action.groupId, action.personId] };
    case "grantConfidential":
      return {
        method: "teamrelay.grantconfidential",
        params: [action.subjectType, action.subjectId],
      };
    case "revokeConfidential":
      return {
        method: "teamrelay.revokeconfidential",
        params: [action.subjectType, action.subjectId],
      };
    case "grantCompliance":
      return { method: "teamrelay.grantcompliance", params: [action.personId] };
    case "revokeCompliance":
      return { method: "teamrelay.revokecompliance", params: [action.personId] };
    case "setRetention":
      return {
        method: "teamrelay.setretention",
        params: [action.scope, action.target, action.keepDays],
      };
    case "createHold":
      return { method: "teamrelay.compliance.createhold", params: [action.hold] };
    case "releaseHold":
      return { method: "teamrelay.compliance.releasehold", params: [action.holdId] };
  }
};

const complianceParams = (action: TeamRelayComplianceAction): RelayCall => {
  switch (action._tag) {
    case "holdHistory":
      return { method: "teamrelay.compliance.holdhistory", params: [action.holdId] };
    case "search":
      return { method: "teamrelay.compliance.search", params: [action.filters] };
    case "export":
      return { method: "teamrelay.compliance.export", params: [action.caseId, action.filters] };
  }
};

const RelayReply = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});
const decodeRelayReply = Schema.decodeUnknownEffect(RelayReply);
const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodePeople = Schema.decodeUnknownEffect(TeamRelayPeople);
const InviteDecision = Schema.Literals(["allow", "request", "deny"]);
const RelayPermissions = Schema.Struct({
  confidentialMode: Schema.Boolean,
  complianceOfficer: Schema.Boolean,
  complianceSession: Schema.NullOr(Schema.Struct({ expiresAt: Schema.String })),
  invite: Schema.Struct({ member: InviteDecision, guest: InviteDecision }),
});
type RelayPermissions = typeof RelayPermissions.Type;
const decodePermissions = Schema.decodeUnknownEffect(RelayPermissions);
const decodeDirectory = Schema.decodeUnknownEffect(TeamRelayComplianceDirectory);
const decodeFullAccess = Schema.decodeUnknownEffect(Schema.Array(TeamRelayFullAccessShare));
const decodeRelayInfo = Schema.decodeUnknownEffect(Schema.Struct({ pubkey: Schema.String }));
const decodeUpload = Schema.decodeUnknownEffect(
  Schema.Struct({ sha256: Schema.String, size: Schema.Number }),
);
const BLOSSOM_AUTH_SECONDS = 5 * 60;
const decodeOrgSettings = Schema.decodeUnknownEffect(TeamRelayOrgSettings);
const decodeGroups = Schema.decodeUnknownEffect(Schema.Array(TeamRelayGroup));
const decodeGrants = Schema.decodeUnknownEffect(TeamRelayGrants);
const decodeInviteRequests = Schema.decodeUnknownEffect(Schema.Array(TeamRelayInviteRequest));
const decodeRetention = Schema.decodeUnknownEffect(Schema.Array(TeamRelayRetentionPolicy));
const decodeHolds = Schema.decodeUnknownEffect(TeamRelayHolds);
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(TeamRelayFoundEvent));
const decodeExport = Schema.decodeUnknownEffect(TeamRelayExport);

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  /** NIP-11 pubkeys by relay URL; a relay's key doesn't change while it runs. */
  const relayPubkeys = new Map<string, string>();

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

  /** POSTs to the relay; a refusal carries the relay's own message and HTTP status. */
  const post = Effect.fn("TeamRelay.post")(function* (
    endpoint: string,
    authorization: string,
    body: Uint8Array,
    contentType: string,
  ) {
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.setHeader("authorization", authorization),
      HttpClientRequest.bodyUint8Array(body, contentType),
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

  /** One NIP-86 admin call signed with this server's key. */
  const call = Effect.fn("TeamRelay.call")(function* (
    url: string,
    method: string,
    params: ReadonlyArray<unknown>,
    signingKey?: Uint8Array,
  ) {
    const key = signingKey ?? (yield* secretKey);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const { body, authorization } = signedCall(key, url, method, params, now);
    return yield* post(adminEndpoint(url), authorization, body, ADMIN_CONTENT_TYPE);
  });

  const understood =
    (what: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((error) =>
          isTeamRelayError(error) ? error : failed(`The relay's ${what} was not understood`)(error),
        ),
      );

  /** How this person invites, as `teamrelay.mypermissions` reports it for a Member. */
  const invitesOf = (decision: RelayPermissions["invite"]["member"]) =>
    decision === "allow" ? "add" : decision === "request" ? "request" : "none";

  const status: Effect.Effect<TeamRelayStatus, TeamRelayError> = Effect.gen(function* () {
    const url = yield* relayUrl;
    if (url === null)
      return {
        url: null,
        pubkey: null,
        state: "not-configured",
        identity: null,
        detail: null,
        permissions: null,
        googleNonces: null,
        complianceSession: null,
      } as const;
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    const base = {
      url,
      pubkey,
      permissions: null,
      googleNonces: googleNonces(pubkey),
      complianceSession: null,
    };
    return yield* call(url, "teamrelay.whoami", []).pipe(
      Effect.flatMap(decodeIdentity),
      Effect.flatMap((identity) =>
        call(url, "teamrelay.mypermissions", []).pipe(
          Effect.flatMap(decodePermissions),
          Effect.option,
          Effect.map((granted): TeamRelayStatus => {
            const relay = granted._tag === "Some" ? granted.value : null;
            return {
              ...base,
              state: "connected",
              identity,
              detail: null,
              permissions:
                relay === null
                  ? null
                  : {
                      confidentialMode: relay.confidentialMode,
                      complianceOfficer: relay.complianceOfficer,
                      invites: invitesOf(relay.invite.member),
                    },
              complianceSession: relay?.complianceOfficer ? relay.complianceSession : null,
            };
          }),
        ),
      ),
      Effect.catch((error) => {
        if (isTeamRelayError(error) && error.reason === "refused" && error.status === 403)
          return Effect.succeed<TeamRelayStatus>({
            ...base,
            state: "unbound",
            identity: null,
            detail: error.detail,
          });
        const detail = isTeamRelayError(error)
          ? error.detail
          : "The relay's answer was not understood.";
        return Effect.succeed<TeamRelayStatus>({
          ...base,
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

  /** POST /auth/google: the NIP-98 event is signed by the key being bound (team-relay docs/auth.md). */
  const bindGoogle = Effect.fn("TeamRelay.bindGoogle")(function* (url: string, idToken: string) {
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const endpoint = googleSignInEndpoint(url);
    const { body, authorization } = signedBind(key, endpoint, idToken, now);
    yield* post(endpoint, authorization, body, "application/json");
  });

  const admin = Effect.fn("TeamRelay.admin")(function* (action: TeamRelayAdminAction) {
    const url = yield* requireUrl;
    switch (action._tag) {
      case "bindGoogle":
        return yield* bindGoogle(url, action.idToken);
      case "startComplianceSession":
        yield* call(url, "teamrelay.compliance.startsession", [action.idToken]);
        return;
      case "endComplianceSession":
        yield* call(url, "teamrelay.compliance.endsession", []);
        return;
      default: {
        const { method, params } = adminParams(action);
        yield* call(url, method, params);
      }
    }
  });

  const org = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* Effect.all(
      {
        settings: call(url, "teamrelay.getorgsettings", []).pipe(Effect.flatMap(decodeOrgSettings)),
        groups: call(url, "teamrelay.listgroups", []).pipe(Effect.flatMap(decodeGroups)),
        grants: call(url, "teamrelay.listgrants", []).pipe(Effect.flatMap(decodeGrants)),
        inviteRequests: call(url, "teamrelay.listinviterequests", []).pipe(
          Effect.flatMap(decodeInviteRequests),
        ),
        retention: call(url, "teamrelay.listretention", []).pipe(Effect.flatMap(decodeRetention)),
        fullAccessShares: call(url, "teamrelay.listfullaccessshares", []).pipe(
          Effect.flatMap(decodeFullAccess),
        ),
      },
      { concurrency: "unbounded" },
    ).pipe(understood("org admin answer"));
  }).pipe(Effect.withSpan("TeamRelay.org"));

  const holds = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* call(url, "teamrelay.compliance.listholds", []).pipe(
      Effect.flatMap(decodeHolds),
      understood("hold list"),
    );
  }).pipe(Effect.withSpan("TeamRelay.holds"));

  const compliance = Effect.fn("TeamRelay.compliance")(function* (
    action: TeamRelayComplianceAction,
  ) {
    const url = yield* requireUrl;
    const { method, params } = complianceParams(action);
    const result = yield* call(url, method, params);
    switch (action._tag) {
      case "holdHistory":
        return {
          _tag: "holdHistory",
          versions: yield* decodeHolds(result).pipe(understood("hold history")),
        } as const;
      case "search":
        return {
          _tag: "search",
          events: yield* decodeEvents(result).pipe(understood("search results")),
        } as const;
      case "export":
        return {
          _tag: "export",
          export: yield* decodeExport(result).pipe(understood("export")),
        } as const;
    }
  });

  const rotateKey = Effect.gen(function* () {
    yield* relayUrl;
    yield* secrets
      .remove(TEAM_RELAY_KEY_SECRET)
      .pipe(Effect.mapError(failed("The old key could not be removed")));
    return yield* status;
  }).pipe(Effect.withSpan("TeamRelay.rotateKey"));

  /** Called when the hold or search form opens; the relay audits each call. */
  const complianceDirectory = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* call(url, "teamrelay.compliance.directory", []).pipe(
      Effect.flatMap(decodeDirectory),
      understood("directory"),
    );
  }).pipe(Effect.withSpan("TeamRelay.complianceDirectory"));

  const credentials = Effect.gen(function* () {
    const url = yield* requireUrl;
    const key = yield* secretKey;
    return { url, secretKey: key, pubkey: bytesToHex(schnorr.getPublicKey(key)) };
  });

  const myPermissions = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* call(url, "teamrelay.mypermissions", []).pipe(
      Effect.flatMap(decodePermissions),
      understood("permissions"),
    );
  }).pipe(Effect.withSpan("TeamRelay.myPermissions"));

  const relayPubkey = Effect.gen(function* () {
    const url = yield* requireUrl;
    const known = relayPubkeys.get(url);
    if (known) return known;
    const response = yield* http
      .execute(
        HttpClientRequest.get(adminEndpoint(url)).pipe(
          HttpClientRequest.setHeader("accept", "application/nostr+json"),
        ),
      )
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          () =>
            new TeamRelayError({ reason: "unreachable", detail: "The relay couldn't be reached." }),
        ),
      );
    const info = yield* response.json.pipe(
      Effect.flatMap(decodeRelayInfo),
      understood("information document"),
    );
    relayPubkeys.set(url, info.pubkey);
    return info.pubkey;
  }).pipe(Effect.withSpan("TeamRelay.relayPubkey"));

  /** A kind 24242 Blossom auth (BUD-01) that names one blob and expires soon. */
  const blossomAuthorization = (
    key: Uint8Array,
    verb: "upload" | "get",
    sha256Hex: string,
    now: number,
    groupId?: string,
  ) => {
    const pubkey = bytesToHex(schnorr.getPublicKey(key));
    const tags = [
      ["t", verb],
      ["x", sha256Hex],
      ["expiration", String(now + BLOSSOM_AUTH_SECONDS)],
      ...(groupId ? [["h", groupId]] : []),
    ];
    const id = bytesToHex(
      sha256(encoder.encode(JSON.stringify([0, pubkey, now, 24242, tags, ""]))),
    );
    const sig = bytesToHex(schnorr.sign(id, key));
    return nostrAuthorization({ id, pubkey, created_at: now, kind: 24242, tags, content: "", sig });
  };

  const blossomFailure = (response: HttpClientResponse.HttpClientResponse) =>
    new TeamRelayError({
      reason: "refused",
      detail:
        response.headers["x-reason"] ?? `The relay's file store answered HTTP ${response.status}.`,
      status: response.status,
    });

  const blossomUnreachable = () =>
    new TeamRelayError({
      reason: "unreachable",
      detail: "The relay's file store couldn't be reached.",
    });

  const blossomUpload = Effect.fn("TeamRelay.blossomUpload")(function* (input: {
    readonly groupId: string;
    readonly bytes: Uint8Array;
    readonly mime: string;
  }) {
    const url = yield* requireUrl;
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const hash = bytesToHex(sha256(input.bytes));
    const response = yield* http
      .execute(
        HttpClientRequest.put(new URL("/upload", adminEndpoint(url)).toString()).pipe(
          HttpClientRequest.setHeader(
            "authorization",
            blossomAuthorization(key, "upload", hash, now, input.groupId),
          ),
          HttpClientRequest.bodyUint8Array(input.bytes, input.mime || "application/octet-stream"),
        ),
      )
      .pipe(Effect.timeout("60 seconds"), Effect.mapError(blossomUnreachable));
    if (response.status !== 200) return yield* blossomFailure(response);
    const uploaded = yield* response.json.pipe(Effect.flatMap(decodeUpload), understood("upload"));
    return { sha256: uploaded.sha256, size: uploaded.size };
  });

  const blossomDownload = Effect.fn("TeamRelay.blossomDownload")(function* (sha256Hex: string) {
    const url = yield* requireUrl;
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const response = yield* http
      .execute(
        HttpClientRequest.get(new URL(`/${sha256Hex}`, adminEndpoint(url)).toString()).pipe(
          HttpClientRequest.setHeader(
            "authorization",
            blossomAuthorization(key, "get", sha256Hex, now),
          ),
        ),
      )
      .pipe(Effect.timeout("60 seconds"), Effect.mapError(blossomUnreachable));
    if (response.status !== 200) return yield* blossomFailure(response);
    const buffer = yield* response.arrayBuffer.pipe(Effect.mapError(blossomUnreachable));
    return {
      mime: response.headers["content-type"] ?? "application/octet-stream",
      bytes: new Uint8Array(buffer),
    };
  });

  return TeamRelay.of({
    status,
    people,
    admin,
    rotateKey,
    org,
    holds,
    compliance,
    complianceDirectory,
    credentials,
    call: Effect.fn("TeamRelay.callRelay")(function* (method, params, key) {
      return yield* call(yield* requireUrl, method, params, key);
    }),
    myPermissions,
    relayPubkey,
    blossomUpload,
    blossomDownload,
  });
});

export const layer = Layer.effect(TeamRelay, make);
