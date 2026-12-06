/**
 * Team Relay (Labs): this server's Nostr key for the org relay, and the relay's NIP-86 admin API
 * called with it. The key lives in the secret store and never leaves the server; each call is a
 * NIP-98 event over the exact request body. The relay is the only judge of who may do what.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  TeamRelayError,
  TeamRelayExport,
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
  type TeamRelayIdentity as Identity,
  type TeamRelayOrg,
  type TeamRelayPermissions,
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

export class TeamRelay extends Context.Service<
  TeamRelay,
  {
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
const decodePermissions = Schema.decodeUnknownEffect(
  Schema.Struct({ confidentialMode: Schema.Boolean, complianceOfficer: Schema.Boolean }),
);
const decodeSession = Schema.decodeUnknownEffect(Schema.Struct({ expiresAt: Schema.String }));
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
  /** The compliance session this key opened. The relay keeps no "current session" call. */
  const session = yield* Ref.make<{ readonly expiresAt: string } | null>(null);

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
  ) {
    const key = yield* secretKey;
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

  /**
   * How this person invites. Members can't read the org's invite setting, so we ask the relay to
   * file a request for the caller's own address. Nothing is filed: the relay refuses with
   * "add people directly" when invites are open, and "already used" only once it has decided
   * that invites are by request.
   */
  const invitesFor = (url: string, identity: Identity) => {
    if (identity.orgRole === "super_admin" || identity.orgRole === "admin")
      return Effect.succeed("add" as const);
    if (identity.orgRole !== "member") return Effect.succeed("none" as const);
    return call(url, "teamrelay.requestinvite", [
      identity.email,
      identity.displayName,
      "member",
    ]).pipe(
      Effect.map(() => "request" as const),
      Effect.catch((error) => {
        const detail = isTeamRelayError(error) ? error.detail : "";
        if (/add people directly/.test(detail)) return Effect.succeed("add" as const);
        if (/already used/.test(detail)) return Effect.succeed("request" as const);
        return Effect.succeed("none" as const);
      }),
    );
  };

  const permissionsFor = (url: string, identity: Identity) =>
    Effect.all(
      [
        call(url, "teamrelay.mypermissions", []).pipe(Effect.flatMap(decodePermissions)),
        invitesFor(url, identity),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([granted, invites]): TeamRelayPermissions => ({ ...granted, invites })),
      Effect.orElseSucceed(() => null),
    );

  const currentSession = Effect.gen(function* () {
    const open = yield* Ref.get(session);
    if (open === null) return null;
    if (Date.parse(open.expiresAt) > (yield* Clock.currentTimeMillis)) return open;
    yield* Ref.set(session, null);
    return null;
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
        Effect.all([permissionsFor(url, identity), currentSession]).pipe(
          Effect.map(([permissions, complianceSession]): TeamRelayStatus => ({
            ...base,
            state: "connected",
            identity,
            detail: null,
            permissions,
            complianceSession: permissions?.complianceOfficer ? complianceSession : null,
          })),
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
      case "startComplianceSession": {
        const opened = yield* call(url, "teamrelay.compliance.startsession", [action.idToken]).pipe(
          Effect.flatMap(decodeSession),
          understood("session"),
        );
        return yield* Ref.set(session, { expiresAt: opened.expiresAt });
      }
      case "endComplianceSession":
        yield* call(url, "teamrelay.compliance.endsession", []);
        return yield* Ref.set(session, null);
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
    // A session belongs to the old key; the relay won't honour it for the new one.
    yield* Ref.set(session, null);
    return yield* status;
  }).pipe(Effect.withSpan("TeamRelay.rotateKey"));

  return TeamRelay.of({ status, people, admin, rotateKey, org, holds, compliance });
});

export const layer = Layer.effect(TeamRelay, make);
