import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  asNostrEvent,
  decideThreadAction,
  hasValidSignature,
  KIND,
  publicKeyOf,
  signEvent,
  tagValue,
  tagValues,
  unwrapGiftWrap,
  type NostrEvent,
} from "./nostr.ts";
import { openRelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelayChat from "./TeamRelayChat.ts";
import * as TeamRelayHost from "./TeamRelayHost.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";

const RELAY_URL = "wss://relay.example.test/";
const NOW = 1_765_000_000;
const RELAY_KEY = new Uint8Array(32).fill(9);
const ALICE_KEY = new Uint8Array(32).fill(1);
const BOB_KEY = new Uint8Array(32).fill(2);
const HOST_KEY = new Uint8Array(32).fill(5);
const ALICE = publicKeyOf(ALICE_KEY);
const BOB = publicKeyOf(BOB_KEY);
const HOST = publicKeyOf(HOST_KEY);

type Level = "view" | "comment" | "suggest" | "prompt" | "full";

interface Person {
  readonly id: string;
  readonly name: string;
  confidential: boolean;
}

interface Channel {
  readonly kind: "public" | "private" | "dm" | "t3_thread";
  readonly members: Set<string>;
  readonly owner?: string;
  readonly host?: string;
}

interface Conn {
  readonly challenge: string;
  pubkey: string | null;
  readonly subs: Map<string, ReadonlyArray<Record<string, unknown>>>;
  readonly out: Queue.Queue<ReadonlyArray<unknown>>;
}

/**
 * A relay with team-relay's rules for what these tests touch: NIP-42 sign-in by a person's or a
 * host's key, channel and DM membership, gift wraps for the recipient only and only with
 * confidential mode, thread channels readable by the owner, host and grantees, and relay-signed
 * grants. With `checkLevels: false` it forwards every thread action, as a compromised relay would.
 */
const makeFakeRelay = Effect.fn("test.makeFakeRelay")(function* (options: {
  readonly checkLevels: boolean;
}) {
  const people = new Map<string, Person>([
    [ALICE, { id: "p-alice", name: "Alice", confidential: false }],
    [BOB, { id: "p-bob", name: "Bob", confidential: false }],
  ]);
  const hosts = new Map<string, string>();
  const channels = new Map<string, Channel>();
  const shares = new Map<string, Map<string, Level>>();
  /** The thread argument of each `teamrelay.sharetargets` call ([] for a new thread). */
  const shareTargetCalls: Array<ReadonlyArray<unknown>> = [];
  const events: Array<NostrEvent> = [];
  const hidden = new Set<string>();
  const conns = new Set<Conn>();
  const stored = yield* Queue.unbounded<NostrEvent>();
  const personOf = (pubkey: string) => people.get(pubkey);
  const keysOf = (personId: string) =>
    [...people].filter(([, p]) => p.id === personId).map(([k]) => k);

  const canRead = (pubkey: string, event: NostrEvent) => {
    if (event.kind === KIND.profile) return true;
    if (event.kind === KIND.giftWrap) return tagValue(event, "p") === pubkey;
    const channel = channels.get(tagValue(event, "h") ?? "");
    if (!channel) return false;
    if (channel.kind === "t3_thread") {
      if (channel.host === pubkey) return true;
      const person = personOf(pubkey);
      return (
        person !== undefined &&
        (channel.owner === person.id || shares.get(tagValue(event, "h")!)?.has(person.id) === true)
      );
    }
    const person = personOf(pubkey);
    return person !== undefined && (channel.members.has(person.id) || channel.kind === "public");
  };

  const matches = (filter: Record<string, unknown>, event: NostrEvent) => {
    if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
    if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false;
    if (typeof filter.since === "number" && event.created_at < filter.since) return false;
    if (typeof filter.until === "number" && event.created_at > filter.until) return false;
    for (const [name, values] of Object.entries(filter)) {
      if (!name.startsWith("#") || !Array.isArray(values)) continue;
      if (!tagValues(event, name.slice(1)).some((v) => values.includes(v))) return false;
    }
    return true;
  };

  const send = (conn: Conn, message: ReadonlyArray<unknown>) => Queue.offer(conn.out, message);

  const store = (event: NostrEvent) =>
    Effect.gen(function* () {
      events.push(event);
      yield* Queue.offer(stored, event);
      for (const conn of conns) {
        if (!conn.pubkey || !canRead(conn.pubkey, event)) continue;
        for (const [id, filters] of conn.subs)
          if (filters.some((f) => matches(f, event))) yield* send(conn, ["EVENT", id, event]);
      }
    });

  const relaySigned = (draft: { kind: number; tags: string[][] }) =>
    signEvent(RELAY_KEY, { ...draft, created_at: NOW, content: "" });

  const publishState = (groupId: string) =>
    Effect.gen(function* () {
      const channel = channels.get(groupId)!;
      yield* store(
        relaySigned({
          kind: KIND.groupMetadata,
          tags: [
            ["d", groupId],
            ["name", groupId],
            [channel.kind === "public" ? "public" : "private"],
            ...(channel.kind === "dm" ? [["dm"]] : []),
            ["h", groupId],
          ],
        }),
      );
      yield* store(
        relaySigned({
          kind: KIND.groupMembers,
          tags: [
            ["d", groupId],
            ...[...channel.members].flatMap((id) => keysOf(id).map((k) => ["p", k])),
            ["h", groupId],
          ],
        }),
      );
    });

  let grantClock = NOW;
  // The relay stamps each grant when it issues it, so a revocation is always the newest.
  const grant = (groupId: string, pubkey: string, level: Level | null, owner = false) =>
    store(
      signEvent(RELAY_KEY, {
        created_at: ++grantClock,
        content: "",
        kind: KIND.threadGrant,
        tags: [
          ["d", `${groupId}:${pubkey}`],
          ["h", groupId],
          ["p", pubkey],
          level === null ? ["revoked"] : ["level", level],
          ["expiration", String(NOW + 86_400)],
          ...(owner ? [["owner"]] : []),
        ],
      }),
    );

  const ingest = (conn: Conn, event: NostrEvent): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const host = hosts.get(conn.pubkey!);
      if (event.kind === KIND.giftWrap) {
        if (host) return "restricted: a T3 host can't send confidential DMs";
        if (!personOf(conn.pubkey!)!.confidential)
          return "restricted: confidential mode is off for you";
        yield* store(event);
        return null;
      }
      if (event.pubkey !== conn.pubkey)
        return "restricted: publish only as the key you authenticated with";
      const groupId = tagValue(event, "h");
      if (host) {
        if (event.kind === KIND.groupCreate && event.tags.some((t) => t[0] === "t3_thread")) {
          channels.set(groupId!, {
            kind: "t3_thread",
            members: new Set([host]),
            owner: host,
            host: conn.pubkey!,
          });
          yield* store(event);
          yield* publishState(groupId!);
          for (const k of keysOf(host)) yield* grant(groupId!, k, "full", true);
          return null;
        }
        const channel = channels.get(groupId ?? "");
        if (event.kind === KIND.threadActivity && channel?.host === conn.pubkey) {
          yield* store(event);
          return null;
        }
        return "restricted: a T3 host posts only shared-thread activity";
      }
      const me = personOf(conn.pubkey!)!;
      if (event.kind === KIND.profile) {
        yield* store(event);
        return null;
      }
      if (event.kind === KIND.groupCreate) {
        const dm = event.tags.some((t) => t[0] === "dm");
        const members = new Set([me.id, ...tagValues(event, "p").map((p) => personOf(p)!.id)]);
        channels.set(groupId!, {
          kind: dm ? "dm" : event.tags.some((t) => t[0] === "private") ? "private" : "public",
          members,
        });
        yield* store(event);
        yield* publishState(groupId!);
        return null;
      }
      const channel = channels.get(groupId ?? "");
      if (!channel) return "invalid: no such channel";
      if (channel.kind === "t3_thread") {
        const level = channel.owner === me.id ? "full" : shares.get(groupId!)?.get(me.id);
        const forwardAnyway = !options.checkLevels && event.kind === KIND.threadAction;
        if (!level && !forwardAnyway) return "invalid: no such channel";
        if (level && event.kind === KIND.threadAction && options.checkLevels) {
          const action = tagValue(event, "action") as Parameters<typeof decideThreadAction>[1];
          if (decideThreadAction(level, action) === "deny")
            return `restricted: a ${level} share can't ${action}`;
        }
        yield* store(event);
        return null;
      }
      if (!channel.members.has(me.id)) return "restricted: join the channel to post in it";
      if (event.kind === KIND.deletion) for (const id of tagValues(event, "e")) hidden.add(id);
      yield* store(event);
      return null;
    });

  const handle = (conn: Conn, message: ReadonlyArray<unknown>) =>
    Effect.gen(function* () {
      const [type, a, ...rest] = message;
      if (type === "AUTH") {
        const event = asNostrEvent(a)!;
        const known = personOf(event.pubkey) !== undefined || hosts.has(event.pubkey);
        const valid =
          hasValidSignature(event) &&
          event.kind === KIND.clientAuth &&
          tagValue(event, "challenge") === conn.challenge &&
          tagValue(event, "relay") === RELAY_URL;
        if (valid && known) conn.pubkey = event.pubkey;
        return yield* send(conn, [
          "OK",
          event.id,
          valid && known,
          valid && known ? "" : "restricted: this key isn't an active member of the org",
        ]);
      }
      if (!conn.pubkey) return;
      if (type === "REQ") {
        const filters = rest as ReadonlyArray<Record<string, unknown>>;
        conn.subs.set(a as string, filters);
        const found = events
          .filter(
            (e) =>
              !hidden.has(e.id) && canRead(conn.pubkey!, e) && filters.some((f) => matches(f, e)),
          )
          .sort((x, y) => y.created_at - x.created_at);
        const limit = filters.find((f) => typeof f.limit === "number")?.limit as number | undefined;
        for (const e of limit === undefined ? found : found.slice(0, limit))
          yield* send(conn, ["EVENT", a, e]);
        return yield* send(conn, ["EOSE", a]);
      }
      if (type === "CLOSE") {
        conn.subs.delete(a as string);
        return;
      }
      if (type === "EVENT") {
        const event = asNostrEvent(a)!;
        const refusal = hasValidSignature(event)
          ? yield* ingest(conn, event)
          : "invalid: bad signature";
        return yield* send(conn, ["OK", event.id, refusal === null, refusal ?? ""]);
      }
    });

  let counter = 0;
  const socket = Layer.succeed(TeamRelaySocket.TeamRelaySocket, {
    open: (url) =>
      Effect.gen(function* () {
        expect(url).toBe(RELAY_URL);
        const conn: Conn = {
          challenge: `challenge-${++counter}`,
          pubkey: null,
          subs: new Map(),
          out: yield* Queue.unbounded<ReadonlyArray<unknown>>(),
        };
        conns.add(conn);
        yield* Effect.addFinalizer(() => Effect.sync(() => conns.delete(conn)));
        yield* send(conn, ["AUTH", conn.challenge]);
        return {
          send: (message: ReadonlyArray<unknown>) => handle(conn, message),
          receive: Queue.take(conn.out),
        };
      }),
  });

  /** NIP-86 and NIP-11 over HTTP; the caller is the NIP-98 event's key. */
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const reply = (body: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));
        if (request.method === "GET") return reply({ pubkey: publicKeyOf(RELAY_KEY) });
        const auth = JSON.parse(
          Buffer.from(
            (request.headers["authorization"] ?? "").replace(/^Nostr /, ""),
            "base64",
          ).toString(),
        );
        const caller = personOf(auth.pubkey);
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        const { method, params } = JSON.parse(body) as { method: string; params: Array<unknown> };
        if (!caller) return reply({ error: "unknown key" }, 403);
        switch (method) {
          case "teamrelay.whoami":
            return reply({
              result: {
                personId: caller.id,
                email: "x@x.test",
                displayName: caller.name,
                orgRole: "member",
              },
            });
          case "teamrelay.mypermissions":
            return reply({
              result: {
                confidentialMode: caller.confidential,
                complianceOfficer: false,
                complianceSession: null,
                invite: { member: "request", guest: "deny" },
              },
            });
          case "teamrelay.listhosts":
            return reply({
              result: [...hosts]
                .filter(([, owner]) => owner === caller.id)
                .map(([pubkey]) => ({ pubkey })),
            });
          case "teamrelay.registerhost": {
            const proof = asNostrEvent(params[2])!;
            if (
              !hasValidSignature(proof) ||
              proof.pubkey !== params[0] ||
              tagValue(proof, "t3_host") !== caller.id
            )
              return reply({ error: "bad proof" }, 400);
            hosts.set(params[0] as string, caller.id);
            return reply({ result: { pubkey: params[0], registered: true } });
          }
          case "teamrelay.sharethread": {
            const [thread, , subjectId, level] = params as [string, string, string, Level];
            const forThread = shares.get(thread) ?? new Map<string, Level>();
            forThread.set(subjectId, level);
            shares.set(thread, forThread);
            yield* Effect.forEach(keysOf(subjectId), (k) => grant(thread, k, level));
            return reply({ result: { changed: true, level } });
          }
          case "teamrelay.unsharethread": {
            const [thread, , subjectId] = params as [string, string, string];
            shares.get(thread)?.delete(subjectId);
            yield* Effect.forEach(keysOf(subjectId), (k) => grant(thread, k, null));
            return reply({ result: { revoked: true } });
          }
          case "teamrelay.sharetargets": {
            shareTargetCalls.push(params);
            return reply({
              result: {
                people: [
                  { id: "p-bob", email: "bob@x.test", displayName: "Bob", orgRole: "member" },
                ],
                groups: [{ id: "g-1", name: "Design" }],
                channels: [{ id: "c-1", groupId: "launch", name: "", kind: "public" }],
                caps: {
                  super_admin: "full",
                  admin: "full",
                  member: "prompt",
                  multi_channel_guest: "comment",
                  single_channel_guest: "view",
                },
              },
            });
          }
          case "teamrelay.listthreadshares": {
            const forThread = shares.get(params[0] as string);
            if (!channels.has(params[0] as string)) return reply({ error: "no such thread" }, 404);
            return reply({
              result: {
                shares: [...(forThread ?? [])].map(([subjectId, level]) => ({
                  subjectType: "person",
                  subjectId,
                  level,
                })),
                people: [...(forThread ?? [])].map(([personId, level]) => ({ personId, level })),
              },
            });
          }
          default:
            return reply({ error: "admins only" }, 403);
        }
      }),
    ),
  );

  /** The next stored event that passes `test`. */
  const next = (test: (event: NostrEvent) => boolean): Effect.Effect<NostrEvent> =>
    Queue.take(stored).pipe(Effect.filterOrElse(test, () => next(test)));

  return { people, events, socket, http, next, shareTargetCalls };
});

type FakeRelay = Effect.Success<ReturnType<typeof makeFakeRelay>>;

const makeLayer = (
  fake: FakeRelay,
  orchestrator: Partial<Orchestrator.OrchestratorV2["Service"]> = {},
) => {
  const secrets = new Map<string, Uint8Array>([
    ["team-relay-nostr-key", ALICE_KEY],
    ["team-relay-host-key", HOST_KEY],
  ]);
  const base = Layer.mergeAll(
    fake.http,
    Layer.mock(ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        teamRelayEnabled: true,
        teamRelayUrl: RELAY_URL,
      }),
    }),
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
      getOrCreateRandom: (name) => Effect.succeed(secrets.get(name)!),
      remove: (name) => Effect.sync(() => void secrets.delete(name)),
    }),
  );
  return Layer.mergeAll(TeamRelayChat.layer, TeamRelayHost.layer).pipe(
    Layer.provide(fake.socket),
    Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)(orchestrator)),
    Layer.provideMerge(TeamRelay.layer),
    Layer.provide(base),
  );
};

/** Bob's own client, straight on the relay. */
const bobConnection = (fake: FakeRelay) =>
  Effect.gen(function* () {
    const sockets = yield* TeamRelaySocket.TeamRelaySocket;
    const wire = yield* sockets.open(RELAY_URL);
    return yield* openRelayConnection(wire, RELAY_URL, BOB_KEY);
  }).pipe(Effect.provide(fake.socket));

const withRelay = <A, E>(
  options: { readonly checkLevels: boolean },
  body: (
    fake: FakeRelay,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  orchestrator: Partial<Orchestrator.OrchestratorV2["Service"]> = {},
) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeRelay(options);
    yield* TestClock.setTime(NOW * 1000);
    return yield* body(fake).pipe(Effect.scoped, Effect.provide(makeLayer(fake, orchestrator)));
  });

describe("TeamRelayChat", () => {
  it.effect(
    "signs in with NIP-42 as this server's key and refuses a key the relay doesn't know",
    () => {
      return withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const overview = yield* chat.overview;
          expect(overview.me).toBe(ALICE);
          // The server published Alice's display name so others can show it.
          expect(
            fake.events.find((e) => e.kind === KIND.profile && e.pubkey === ALICE)?.content,
          ).toContain("Alice");
          const stranger = yield* Effect.flip(
            Effect.gen(function* () {
              const sockets = yield* TeamRelaySocket.TeamRelaySocket;
              return yield* openRelayConnection(
                yield* sockets.open(RELAY_URL),
                RELAY_URL,
                new Uint8Array(32).fill(7),
              );
            }).pipe(Effect.provide(fake.socket)),
          );
          expect(stranger).toMatchObject({
            reason: "refused",
            detail: "this key isn't an active member of the org",
          });
        }),
      );
    },
  );

  it.effect("creates a channel, posts, edits, deletes and pages history, with live updates", () => {
    return withRelay({ checkLevels: true }, () =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({
          _tag: "createChannel",
          name: "General",
          private: false,
        });
        const conversation = { _tag: "group" as const, groupId: groupId! };
        const live = yield* Queue.unbounded<unknown>();
        yield* chat.subscribe({ conversation }).pipe(
          Stream.runForEach((event) => Queue.offer(live, event)),
          Effect.forkScoped,
        );
        const overview = yield* chat.overview;
        expect(overview.channels.find((c) => c.groupId === groupId)).toMatchObject({
          kind: "public",
          member: true,
        });

        const posted = yield* chat.act({ _tag: "post", groupId: groupId!, content: "hello" });
        const seen = yield* Queue.take(live);
        expect(seen).toMatchObject({
          _tag: "message",
          message: { id: posted.eventId, content: "hello" },
        });
        yield* chat.act({
          _tag: "edit",
          groupId: groupId!,
          eventId: posted.eventId!,
          content: "hello, all",
        });
        expect(yield* Queue.take(live)).toMatchObject({
          _tag: "message",
          message: { id: posted.eventId, edited: true },
        });

        const page = yield* chat.history({ conversation });
        expect(page.messages).toEqual([
          expect.objectContaining({
            id: posted.eventId,
            content: "hello, all",
            edited: true,
            author: ALICE,
          }),
        ]);
        expect(page.hasMore).toBe(false);

        yield* chat.act({ _tag: "delete", groupId: groupId!, eventId: posted.eventId! });
        expect(yield* Queue.take(live)).toMatchObject({ _tag: "deleted", ids: [posted.eventId] });
        expect((yield* chat.history({ conversation })).messages).toEqual([]);
      }),
    );
  });

  it.effect("starts a relay-readable DM, reuses it, and reads the other person's reply", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [BOB] });
        expect(groupId).toMatch(/^dm-/);
        expect((yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId).toBe(groupId);
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW - 1,
            tags: [["h", groupId!]],
            content: "hi Alice",
          }),
        );
        yield* chat.act({ _tag: "post", groupId: groupId!, content: "hi Bob" });
        const page = yield* chat.history({ conversation: { _tag: "group", groupId: groupId! } });
        expect(page.messages.map((m) => [m.author, m.content])).toEqual([
          [BOB, "hi Alice"],
          [ALICE, "hi Bob"],
        ]);
        const dm = (yield* chat.overview).channels.find((c) => c.groupId === groupId);
        expect(dm).toMatchObject({ kind: "dm", member: true });
      }),
    );
  });

  it.effect("sends a confidential DM only with confidential mode, end-to-end encrypted", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const off = yield* Effect.flip(
          chat.act({ _tag: "sendConfidential", peer: BOB, content: "secret" }),
        );
        expect(off).toMatchObject({
          reason: "refused",
          detail: "Confidential mode is off for you. Ask an Admin for it.",
        });
        // Refused before anything was signed or sent, not just refused by the relay.
        expect(fake.events.filter((e) => e.kind === KIND.giftWrap)).toEqual([]);

        fake.people.get(ALICE)!.confidential = true;
        yield* chat.act({ _tag: "sendConfidential", peer: BOB, content: "secret" });
        const wraps = fake.events.filter((e) => e.kind === KIND.giftWrap);
        expect(wraps.map((w) => tagValue(w, "p")).sort()).toEqual([ALICE, BOB].sort());
        expect(wraps.every((w) => !w.content.includes("secret"))).toBe(true);
        const toBob = wraps.find((w) => tagValue(w, "p") === BOB)!;
        expect(unwrapGiftWrap(BOB_KEY, toBob)).toMatchObject({ pubkey: ALICE, content: "secret" });

        const page = yield* chat.history({ conversation: { _tag: "confidential", peer: BOB } });
        expect(page.messages.map((m) => m.content)).toEqual(["secret"]);
        expect((yield* chat.overview).confidentialPeers.map((p) => p.peer)).toEqual([BOB]);
      }),
    );
  });
});

describe("TeamRelayHost", () => {
  const threadId = ThreadId.make("thread-1");
  const withHost = <A, E>(
    checkLevels: boolean,
    body: (harness: {
      readonly fake: FakeRelay;
      readonly dispatched: ReadonlyArray<OrchestrationV2ServerCommand>;
      readonly threadEvents: Queue.Queue<OrchestrationV2StoredEvent>;
    }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const threadEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      return yield* withRelay({ checkLevels }, (fake) => body({ fake, dispatched, threadEvents }), {
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: dispatched.length, storedEvents: [] };
          }),
        getThreadShell: () => Effect.succeed({ title: "Fix the login bug" } as never),
        getThreadEventSequence: () => Effect.succeed(0),
        streamStoredEventsFrom: () => Stream.fromQueue(threadEvents),
      });
    });

  /** Bob sends a kind 4010 and waits for the host's answer to it. */
  const bobActs = (fake: FakeRelay, groupId: string, action: string, text?: string) =>
    Effect.gen(function* () {
      const bob = yield* bobConnection(fake);
      const event = signEvent(BOB_KEY, {
        kind: KIND.threadAction,
        created_at: NOW,
        tags: [
          ["h", groupId],
          ["action", action],
        ],
        content: JSON.stringify(text === undefined ? {} : { text }),
      });
      yield* bob.publish(event);
      const answer = yield* fake.next(
        (e) => e.kind === KIND.threadActivity && e.content.includes(event.id),
      );
      return JSON.parse(answer.content) as { outcome: string; reason?: string };
    });

  it.effect("lists share targets from the relay, for a new thread and then the shared one", () =>
    withHost(true, ({ fake }) =>
      Effect.gen(function* () {
        const host = yield* TeamRelayHost.TeamRelayHost;
        const before = yield* host.sharing(threadId);
        expect(before.candidates).toEqual({
          people: [{ id: "p-bob", displayName: "Bob" }],
          groups: [{ id: "g-1", name: "Design" }],
          channels: [{ id: "c-1", name: "launch" }],
        });
        expect(before.caps?.member).toBe("prompt");
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "person",
          subjectId: "p-bob",
          level: "view",
        });
        const after = yield* host.sharing(threadId);
        expect(after.people).toEqual([{ personId: "p-bob", displayName: "Bob", level: "view" }]);
        expect(fake.shareTargetCalls).toEqual([[], [TeamRelayHost.threadGroupId(HOST, threadId)]]);
      }),
    ),
  );

  it.effect(
    "registers its host key, mirrors the thread, and runs a prompt from a prompt-level share",
    () => {
      return withHost(true, ({ fake, dispatched, threadEvents }) =>
        Effect.gen(function* () {
          const host = yield* TeamRelayHost.TeamRelayHost;
          yield* host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "prompt",
          });
          const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
          const created = fake.events.find((e) => e.kind === KIND.groupCreate && e.pubkey === HOST);
          expect(created?.tags).toContainEqual(["t3_thread"]);
          expect(tagValue(created!, "h")).toBe(groupId);
          expect((yield* host.sharing(threadId)).shares).toEqual([
            { subjectType: "person", subjectId: "p-bob", level: "prompt" },
          ]);

          yield* Queue.offer(threadEvents, {
            sequence: 1,
            commandId: null,
            event: {
              type: "message.updated",
              payload: { id: "m-1", role: "assistant", text: "Done.", streaming: false },
            },
          } as unknown as OrchestrationV2StoredEvent);
          const mirrored = yield* fake.next(
            (e) => e.kind === KIND.threadActivity && e.pubkey === HOST,
          );
          expect(JSON.parse(mirrored.content)).toMatchObject({
            _tag: "message",
            messageId: "m-1",
            text: "Done.",
          });

          expect(yield* bobActs(fake, groupId, "send_prompt", "please add a test")).toMatchObject({
            outcome: "done",
          });
          expect(dispatched).toEqual([
            expect.objectContaining({
              type: "message.dispatch",
              threadId,
              text: "please add a test",
            }),
          ]);
        }),
      );
    },
  );

  it.effect(
    "refuses an action above the sender's grant even when the relay lets it through",
    () => {
      return withHost(false, ({ fake, dispatched }) =>
        Effect.gen(function* () {
          const host = yield* TeamRelayHost.TeamRelayHost;
          yield* host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "view",
          });
          const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
          const answer = yield* bobActs(fake, groupId, "send_prompt", "rm -rf /");
          expect(answer).toMatchObject({ outcome: "refused" });
          expect(dispatched).toEqual([]);
          // Revoking counts on the next action: a later prompt is refused too.
          yield* host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "prompt",
          });
          yield* host.shareAction({
            _tag: "unshare",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
          });
          expect(yield* bobActs(fake, groupId, "send_prompt", "again")).toMatchObject({
            outcome: "refused",
          });
          expect(dispatched).toEqual([]);
        }),
      );
    },
  );
});
