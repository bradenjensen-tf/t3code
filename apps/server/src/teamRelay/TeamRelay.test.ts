import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TeamRelay from "./TeamRelay.ts";

const RELAY = "wss://relay.example.test/";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly params: ReadonlyArray<unknown>;
  readonly pubkey: string;
}

const GOOGLE = "https://relay.example.test/auth/google";

/**
 * A relay that checks NIP-98 the way team-relay does (signature, kind, u, method, payload hash)
 * and answers from `answer`, keyed by method. `POST /auth/google` is seen as method
 * "auth/google" with the ID token as its one param.
 */
const fakeRelay = (
  seen: Array<Seen>,
  answer: (method: string, pubkey: string) => { status: number; body: unknown },
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
        const header = request.headers["authorization"] ?? "";
        const event = JSON.parse(
          Buffer.from(header.replace(/^Nostr /, ""), "base64").toString("utf8"),
        );
        const id = bytesToHex(
          sha256(
            new TextEncoder().encode(
              JSON.stringify([
                0,
                event.pubkey,
                event.created_at,
                event.kind,
                event.tags,
                event.content,
              ]),
            ),
          ),
        );
        const tag = (name: string) => event.tags.find((t: string[]) => t[0] === name)?.[1];
        const google = request.url === GOOGLE;
        const valid =
          id === event.id &&
          schnorr.verify(event.sig, event.id, event.pubkey) &&
          event.kind === 27235 &&
          tag("u") === (google ? GOOGLE : RELAY) &&
          tag("method") === "POST" &&
          tag("payload") === bytesToHex(sha256(body)) &&
          request.headers["content-type"] ===
            (google ? "application/json" : "application/nostr+json+rpc");
        if (!valid)
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "bad NIP-98" }, { status: 401 }),
          );
        const parsed = JSON.parse(new TextDecoder().decode(body));
        const { method, params } = google
          ? { method: "auth/google", params: [parsed.idToken] }
          : parsed;
        seen.push({ url: request.url, method, params, pubkey: event.pubkey });
        const reply = answer(method, event.pubkey);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(reply.body, { status: reply.status }),
        );
      }),
    ),
  );

const layerFor = (settings: Partial<ServerSettings>, relay: Layer.Layer<HttpClient.HttpClient>) => {
  const secrets = new Map<string, Uint8Array>();
  let counter = 0;
  return {
    secrets,
    layer: TeamRelay.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          relay,
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...settings }),
          }),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
            getOrCreateRandom: (name, bytes) =>
              Effect.sync(() => {
                const existing = secrets.get(name);
                if (existing) return existing;
                const created = new Uint8Array(bytes).fill(++counter);
                secrets.set(name, created);
                return created;
              }),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
        ),
      ),
    ),
  };
};

const BOB = { personId: "p-bob", email: "bob@x.test", displayName: "Bob", orgRole: "admin" };

type InviteDecision = "allow" | "request" | "deny";
/** `teamrelay.mypermissions` as the relay answers it. */
const permissions = (
  overrides: {
    confidentialMode?: boolean;
    complianceOfficer?: boolean;
    complianceSession?: { expiresAt: string } | null;
    member?: InviteDecision;
  } = {},
) => ({
  status: 200,
  body: {
    result: {
      confidentialMode: overrides.confidentialMode ?? false,
      complianceOfficer: overrides.complianceOfficer ?? false,
      complianceSession: overrides.complianceSession ?? null,
      invite: { member: overrides.member ?? "allow", guest: "deny" },
    },
  },
});

describe("TeamRelay", () => {
  it.effect("refuses every call while the Labs flag is off", () => {
    const { layer } = layerFor(
      { teamRelayEnabled: false, teamRelayUrl: RELAY },
      fakeRelay([], () => ({ status: 200, body: {} })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const error = yield* Effect.flip(relay.status);
      expect(error).toMatchObject({ _tag: "TeamRelayError", reason: "disabled" });
      expect(yield* Effect.flip(relay.admin({ _tag: "deactivate", personId: "p" }))).toMatchObject({
        reason: "disabled",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("is not configured without a URL, and makes no key or call", () => {
    const seen: Seen[] = [];
    const { layer, secrets } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: "" },
      fakeRelay(seen, () => ({ status: 200, body: {} })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect(yield* relay.status).toEqual({
        url: null,
        pubkey: null,
        state: "not-configured",
        identity: null,
        detail: null,
        permissions: null,
        googleNonces: null,
        complianceSession: null,
      });
      expect(yield* Effect.flip(relay.people)).toMatchObject({ reason: "not-configured" });
      expect(seen).toEqual([]);
      expect(secrets.size).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("signs calls with its stored key; the relay names who it belongs to", () => {
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.whoami"
          ? { status: 200, body: { result: BOB } }
          : method === "teamrelay.mypermissions"
            ? permissions({ confidentialMode: true })
            : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const status = yield* relay.status;
      expect(status).toMatchObject({
        url: RELAY,
        state: "connected",
        identity: BOB,
        detail: null,
        permissions: { confidentialMode: true, complianceOfficer: false, invites: "add" },
        complianceSession: null,
      });
      expect(status.pubkey).toMatch(/^[0-9a-f]{64}$/);
      // The relay's bindNonce and stepUpNonce for this key.
      const hex = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));
      expect(status.googleNonces).toEqual({
        bind: hex(`team-relay-bind:${status.pubkey}`),
        stepUp: hex(`team-relay-stepup:${status.pubkey}`),
      });
      // The same key every time, posted to the relay's https form.
      yield* relay.status;
      expect(seen.map((s) => [s.url, s.method, s.pubkey])).toEqual([
        ["https://relay.example.test/", "teamrelay.whoami", status.pubkey],
        ["https://relay.example.test/", "teamrelay.mypermissions", status.pubkey],
        ["https://relay.example.test/", "teamrelay.whoami", status.pubkey],
        ["https://relay.example.test/", "teamrelay.mypermissions", status.pubkey],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("an unknown key is unbound; a broken relay is unreachable", () => {
    let mode: "unbound" | "down" = "unbound";
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay([], () =>
        mode === "unbound"
          ? { status: 403, body: { error: "this key doesn't belong to an active person" } }
          : { status: 500, body: "<html>" },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect(yield* relay.status).toMatchObject({
        state: "unbound",
        identity: null,
        detail: "this key doesn't belong to an active person",
      });
      mode = "down";
      expect(yield* relay.status).toMatchObject({ state: "unreachable" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("maps admin actions to NIP-86 calls and passes the relay's refusals through", () => {
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.setrole"
          ? { status: 403, body: { error: "can't change admin to super_admin" } }
          : { status: 200, body: { result: true } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      yield* relay.admin({
        _tag: "addPerson",
        email: "n@x.test",
        displayName: "N",
        orgRole: "single_channel_guest",
        guestExpiresAt: "2027-01-01T00:00:00Z",
      });
      yield* relay.admin({ _tag: "deactivate", personId: "p1" });
      yield* relay.admin({ _tag: "reactivate", personId: "p1" });
      yield* relay.admin({ _tag: "addKey", personId: "p1", pubkey: "a".repeat(64) });
      yield* relay.admin({ _tag: "revokeKey", pubkey: "a".repeat(64), reason: "lost" });
      yield* relay.admin({
        _tag: "requestInvite",
        email: "r@x.test",
        displayName: "R",
        orgRole: "member",
      });
      yield* relay.admin({ _tag: "decideInvite", requestId: "q1", decision: "decline" });
      yield* relay.admin({
        _tag: "setOrgSettings",
        patch: { membersCanInvite: true, threadShareCaps: { member: "view" } },
      });
      yield* relay.admin({ _tag: "createGroup", name: "Legal" });
      yield* relay.admin({ _tag: "archiveGroup", groupId: "g1" });
      yield* relay.admin({ _tag: "addGroupMember", groupId: "g1", personId: "p1" });
      yield* relay.admin({ _tag: "removeGroupMember", groupId: "g1", personId: "p1" });
      yield* relay.admin({ _tag: "grantConfidential", subjectType: "group", subjectId: "g1" });
      yield* relay.admin({ _tag: "revokeConfidential", subjectType: "person", subjectId: "p1" });
      yield* relay.admin({ _tag: "grantCompliance", personId: "p1" });
      yield* relay.admin({ _tag: "revokeCompliance", personId: "p1" });
      yield* relay.admin({
        _tag: "setRetention",
        scope: "channel_kind",
        target: "dm",
        keepDays: null,
      });
      yield* relay.admin({ _tag: "createHold", hold: { caseId: "C-1", custodians: ["p1"] } });
      yield* relay.admin({ _tag: "releaseHold", holdId: "h1" });
      expect(
        yield* Effect.flip(
          relay.admin({ _tag: "setRole", personId: "p1", orgRole: "super_admin" }),
        ),
      ).toMatchObject({
        reason: "refused",
        status: 403,
        detail: "can't change admin to super_admin",
      });
      expect(seen.map((s) => [s.method, s.params])).toEqual([
        ["teamrelay.addperson", ["n@x.test", "N", "single_channel_guest", "2027-01-01T00:00:00Z"]],
        ["teamrelay.deactivate", ["p1"]],
        ["teamrelay.reactivate", ["p1"]],
        ["teamrelay.addkey", ["p1", "a".repeat(64)]],
        ["banpubkey", ["a".repeat(64), "lost"]],
        ["teamrelay.requestinvite", ["r@x.test", "R", "member"]],
        ["teamrelay.decideinvite", ["q1", "decline"]],
        [
          "teamrelay.setorgsettings",
          [{ membersCanInvite: true, threadShareCaps: { member: "view" } }],
        ],
        ["teamrelay.creategroup", ["Legal"]],
        ["teamrelay.archivegroup", ["g1"]],
        ["teamrelay.addgroupmember", ["g1", "p1"]],
        ["teamrelay.removegroupmember", ["g1", "p1"]],
        ["teamrelay.grantconfidential", ["group", "g1"]],
        ["teamrelay.revokeconfidential", ["person", "p1"]],
        ["teamrelay.grantcompliance", ["p1"]],
        ["teamrelay.revokecompliance", ["p1"]],
        ["teamrelay.setretention", ["channel_kind", "dm", null]],
        ["teamrelay.compliance.createhold", [{ caseId: "C-1", custodians: ["p1"] }]],
        ["teamrelay.compliance.releasehold", ["h1"]],
        ["teamrelay.setrole", ["p1", "super_admin"]],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the people list, and refuses one it can't understand", () => {
    let body: unknown = [
      {
        id: "p1",
        email: "a@x.test",
        displayName: "A",
        orgRole: "member",
        status: "active",
        guestExpiresAt: null,
        keys: [],
      },
    ];
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay([], () => ({ status: 200, body: { result: body } })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect((yield* relay.people).map((p) => p.email)).toEqual(["a@x.test"]);
      body = [{ id: "p1" }];
      expect(yield* Effect.flip(relay.people)).toMatchObject({ reason: "failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("rotating replaces the key", () => {
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay([], () => ({ status: 403, body: { error: "unknown key" } })),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const before = (yield* relay.status).pubkey;
      const after = (yield* relay.rotateKey).pubkey;
      expect(after).toMatch(/^[0-9a-f]{64}$/);
      expect(after).not.toBe(before);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the invite mode from the relay and never files a request to find it", () => {
    let member: InviteDecision = "request";
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay(seen, (method) => {
        if (method === "teamrelay.whoami")
          return { status: 200, body: { result: { ...BOB, orgRole: "member" } } };
        if (method === "teamrelay.mypermissions") return permissions({ member });
        return { status: 403, body: { error: "?" } };
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect((yield* relay.status).permissions?.invites).toBe("request");
      member = "allow";
      expect((yield* relay.status).permissions?.invites).toBe("add");
      member = "deny";
      expect((yield* relay.status).permissions?.invites).toBe("none");
      expect(seen.map((s) => s.method)).not.toContain("teamrelay.requestinvite");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "binds the key at /auth/google, signed by that key, and passes refusals through",
    () => {
      const seen: Seen[] = [];
      let reply = { status: 200, body: { personId: "p-bob", orgRole: "admin" } as unknown };
      const { layer } = layerFor(
        { teamRelayEnabled: true, teamRelayUrl: RELAY },
        fakeRelay(seen, () => reply),
      );
      return Effect.gen(function* () {
        const relay = yield* TeamRelay.TeamRelay;
        yield* relay.admin({ _tag: "bindGoogle", idToken: "id-token" });
        const pubkey = (yield* relay.rotateKey).pubkey;
        reply = { status: 403, body: { error: "this Google account can't sign in to this org" } };
        expect(
          yield* Effect.flip(relay.admin({ _tag: "bindGoogle", idToken: "id-token-2" })),
        ).toMatchObject({
          reason: "refused",
          status: 403,
          detail: "this Google account can't sign in to this org",
        });
        const binds = seen.filter((s) => s.method === "auth/google");
        expect(binds.map((s) => [s.url, s.params])).toEqual([
          [GOOGLE, ["id-token"]],
          [GOOGLE, ["id-token-2"]],
        ]);
        expect(binds[1]?.pubkey).toBe(pubkey);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reads org admin in one go, and refuses an answer it can't understand", () => {
    let groups: unknown = [
      { id: "g1", name: "Legal", createdAt: "2026-12-01T00:00:00Z", memberIds: ["p1"] },
    ];
    const org: Record<string, unknown> = {
      "teamrelay.getorgsettings": {
        membersCanCreateChannels: true,
        membersCanInvite: false,
        guestsEnabled: true,
        confidentialModeEnabled: false,
        threadShareCaps: {
          super_admin: "full",
          admin: "full",
          member: "prompt",
          multi_channel_guest: "view",
          single_channel_guest: "view",
        },
      },
      "teamrelay.listgrants": {
        confidential: [
          {
            subjectType: "group",
            subjectId: "g1",
            grantedBy: "p-bob",
            grantedAt: "2026-12-02T00:00:00Z",
          },
        ],
        compliance: [],
      },
      "teamrelay.listinviterequests": [],
      "teamrelay.listfullaccessshares": [
        {
          thread: "t3-abc",
          ownerId: "p-bob",
          subjectType: "person",
          subjectId: "p-ann",
          grantedBy: "p-bob",
          grantedAt: "2026-12-04T00:00:00Z",
        },
      ],
      "teamrelay.listretention": [
        { scope: "org", target: "", keepDays: null, setBy: "p-bob", setAt: "2026-12-03T00:00:00Z" },
      ],
    };
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay([], (method) =>
        method === "teamrelay.listgroups"
          ? { status: 200, body: { result: groups } }
          : method in org
            ? { status: 200, body: { result: org[method] } }
            : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const read = yield* relay.org;
      expect(read.groups.map((g) => g.name)).toEqual(["Legal"]);
      expect(read.settings.threadShareCaps.member).toBe("prompt");
      expect(read.grants.confidential[0]?.subjectId).toBe("g1");
      expect(read.retention[0]?.keepDays).toBeNull();
      expect(read.fullAccessShares.map((share) => [share.thread, share.subjectId])).toEqual([
        ["t3-abc", "p-ann"],
      ]);
      groups = [{ id: "g1" }];
      expect(yield* Effect.flip(relay.org)).toMatchObject({ reason: "failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows the compliance session the relay reports, and only to an officer", () => {
    const seen: Seen[] = [];
    let session: { expiresAt: string } | null = null;
    let complianceOfficer = true;
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay(seen, (method) => {
        switch (method) {
          case "teamrelay.whoami":
            return { status: 200, body: { result: BOB } };
          case "teamrelay.mypermissions":
            return permissions({ complianceOfficer, complianceSession: session });
          case "teamrelay.compliance.startsession":
            session = { expiresAt: "2026-12-05T01:00:00.000Z" };
            return { status: 200, body: { result: { sessionId: "s1", ...session } } };
          case "teamrelay.compliance.endsession":
            session = null;
            return { status: 200, body: { result: { ended: 1 } } };
          default:
            return { status: 400, body: { error: "?" } };
        }
      }),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      expect((yield* relay.status).complianceSession).toBeNull();
      yield* relay.admin({ _tag: "startComplianceSession", idToken: "step-up" });
      expect((yield* relay.status).complianceSession).toEqual({
        expiresAt: "2026-12-05T01:00:00.000Z",
      });
      // Another server's session, or one this server lost on restart, still shows.
      session = { expiresAt: "2026-12-05T02:00:00.000Z" };
      expect((yield* relay.status).complianceSession).toEqual(session);
      yield* relay.admin({ _tag: "endComplianceSession" });
      expect((yield* relay.status).complianceSession).toBeNull();
      session = { expiresAt: "2026-12-05T03:00:00.000Z" };
      complianceOfficer = false;
      expect((yield* relay.status).complianceSession).toBeNull();
      expect(
        seen
          .filter((s) => s.method.startsWith("teamrelay.compliance"))
          .map((s) => [s.method, s.params]),
      ).toEqual([
        ["teamrelay.compliance.startsession", ["step-up"]],
        ["teamrelay.compliance.endsession", []],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads the compliance directory once per call and refuses a malformed one", () => {
    let directory: unknown = {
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
        { id: "c-1", groupId: "general", name: "General", kind: "public", archivedAt: null },
      ],
    };
    const seen: Seen[] = [];
    const { layer } = layerFor(
      { teamRelayEnabled: true, teamRelayUrl: RELAY },
      fakeRelay(seen, (method) =>
        method === "teamrelay.compliance.directory"
          ? { status: 200, body: { result: directory } }
          : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const read = yield* relay.complianceDirectory;
      expect(read.people.map((p) => p.displayName)).toEqual(["Ann"]);
      expect(read.channels.map((c) => c.groupId)).toEqual(["general"]);
      expect(seen.map((s) => [s.method, s.params])).toEqual([
        ["teamrelay.compliance.directory", []],
      ]);
      directory = { people: [{ id: "p-ann" }], channels: [] };
      expect(yield* Effect.flip(relay.complianceDirectory)).toMatchObject({ reason: "failed" });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "returns holds, history, search results and exports, and passes an export refusal through",
    () => {
      const seen: Seen[] = [];
      const hold = {
        id: "h1",
        version: 1,
        caseId: "C-1",
        name: "",
        custodians: ["p1"],
        channels: [],
        query: null,
        from: null,
        to: null,
        status: "active",
        createdBy: "p-bob",
        createdAt: "2026-12-04T00:00:00Z",
      };
      const found = {
        event: {
          id: "e1",
          pubkey: "b".repeat(64),
          created_at: 1,
          kind: 9,
          tags: [["h", "c1"]],
          content: "hi",
          sig: "s",
        },
        receivedAt: "2026-12-04T00:00:00Z",
        hiddenAt: null,
        supersededBy: null,
        channel: { id: "c1", groupId: "c1", kind: "public" },
      };
      let exportsOn = true;
      const { layer } = layerFor(
        { teamRelayEnabled: true, teamRelayUrl: RELAY },
        fakeRelay(seen, (method) => {
          switch (method) {
            case "teamrelay.compliance.listholds":
              return { status: 200, body: { result: [hold] } };
            case "teamrelay.compliance.holdhistory":
              return {
                status: 200,
                body: { result: [hold, { ...hold, version: 2, status: "released" }] },
              };
            case "teamrelay.compliance.search":
              return { status: 200, body: { result: [found] } };
            case "teamrelay.compliance.export":
              return exportsOn
                ? {
                    status: 200,
                    body: {
                      result: {
                        manifestSha256: "f".repeat(64),
                        events: 1,
                        files: { "events.jsonl": "e30K" },
                      },
                    },
                  }
                : { status: 403, body: { error: "exports are off (EDISCOVERY_EXPORT)" } };
            default:
              return { status: 400, body: { error: "?" } };
          }
        }),
      );
      return Effect.gen(function* () {
        const relay = yield* TeamRelay.TeamRelay;
        expect((yield* relay.holds).map((h) => h.caseId)).toEqual(["C-1"]);
        const history = yield* relay.compliance({ _tag: "holdHistory", holdId: "h1" });
        expect(history._tag === "holdHistory" && history.versions.map((v) => v.status)).toEqual([
          "active",
          "released",
        ]);
        const filters = { custodians: ["p1"], kinds: [9], text: "hi" };
        const search = yield* relay.compliance({ _tag: "search", filters });
        expect(search._tag === "search" && search.events[0]?.event.content).toBe("hi");
        const bundle = yield* relay.compliance({ _tag: "export", caseId: "C-1", filters });
        expect(bundle._tag === "export" && bundle.export.manifestSha256).toBe("f".repeat(64));
        exportsOn = false;
        expect(
          yield* Effect.flip(relay.compliance({ _tag: "export", caseId: "C-1", filters })),
        ).toMatchObject({
          reason: "refused",
          status: 403,
          detail: "exports are off (EDISCOVERY_EXPORT)",
        });
        expect(seen.map((s) => [s.method, s.params])).toEqual([
          ["teamrelay.compliance.listholds", []],
          ["teamrelay.compliance.holdhistory", ["h1"]],
          ["teamrelay.compliance.search", [filters]],
          ["teamrelay.compliance.export", ["C-1", filters]],
          ["teamrelay.compliance.export", ["C-1", filters]],
        ]);
      }).pipe(Effect.provide(layer));
    },
  );
});
