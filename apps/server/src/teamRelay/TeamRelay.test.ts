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
  readonly params: ReadonlyArray<string>;
  readonly pubkey: string;
}

/**
 * A relay that checks NIP-98 the way team-relay does (signature, kind, u, method, payload hash)
 * and answers from `answer`, keyed by method.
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
        const valid =
          id === event.id &&
          schnorr.verify(event.sig, event.id, event.pubkey) &&
          event.kind === 27235 &&
          tag("u") === RELAY &&
          tag("method") === "POST" &&
          tag("payload") === bytesToHex(sha256(body)) &&
          request.headers["content-type"] === "application/nostr+json+rpc";
        if (!valid)
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ error: "bad NIP-98" }, { status: 401 }),
          );
        const { method, params } = JSON.parse(new TextDecoder().decode(body));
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
          : { status: 400, body: { error: "?" } },
      ),
    );
    return Effect.gen(function* () {
      const relay = yield* TeamRelay.TeamRelay;
      const status = yield* relay.status;
      expect(status).toMatchObject({ url: RELAY, state: "connected", identity: BOB, detail: null });
      expect(status.pubkey).toMatch(/^[0-9a-f]{64}$/);
      // The same key every time, posted to the relay's https form.
      yield* relay.status;
      expect(seen.map((s) => [s.url, s.method, s.pubkey])).toEqual([
        ["https://relay.example.test/", "teamrelay.whoami", status.pubkey],
        ["https://relay.example.test/", "teamrelay.whoami", status.pubkey],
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
});
