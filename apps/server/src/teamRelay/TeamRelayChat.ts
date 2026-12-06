/**
 * Team Relay chat (Labs) as this server's person: channels and standard DMs (NIP-29), confidential
 * DMs (NIP-17 gift wraps, only with confidential mode), files (Blossom) and actions in threads
 * shared with this person. One relay session per key, opened on first use; clients get decoded
 * messages and never the key. The relay decides every read and write.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import {
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  TeamRelayError,
  TeamRelayIdentity,
  TeamRelayThreadActivity,
  teamRelayConversationKey,
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatActionResult,
  type TeamRelayChatChannel,
  type TeamRelayChatEvent,
  type TeamRelayChatHistory,
  type TeamRelayChatHistoryInput,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayChatSubscribeInput,
  type TeamRelayThreadActivityEntry,
  type TeamRelayThreadShareLevel,
} from "@t3tools/contracts";

import {
  giftWrapDm,
  KIND,
  ProfileContent,
  profileName,
  signEvent,
  tagValue,
  tagValues,
  ThreadActionPayload,
  unwrapGiftWrap,
  type NostrEvent,
  type Rumor,
} from "./nostr.ts";
import { openRelayConnection, type RelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";

export class TeamRelayChat extends Context.Service<
  TeamRelayChat,
  {
    readonly overview: Effect.Effect<TeamRelayChatOverview, TeamRelayError>;
    readonly history: (
      input: TeamRelayChatHistoryInput,
    ) => Effect.Effect<TeamRelayChatHistory, TeamRelayError>;
    readonly subscribe: (
      input: TeamRelayChatSubscribeInput,
    ) => Stream.Stream<TeamRelayChatEvent, TeamRelayError>;
    readonly act: (
      action: TeamRelayChatAction,
    ) => Effect.Effect<TeamRelayChatActionResult, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayChat") {}

const PAGE = 50;
/** NIP-59 backdates wraps up to two days, so a live wrap filter has to reach that far back. */
const WRAP_LOOKBACK_SECONDS = 2 * 24 * 60 * 60 + 60;
const CONFIDENTIAL_LOAD_LIMIT = 500;
const LIVE_KINDS = [
  KIND.chat,
  KIND.messageEdit,
  KIND.deletion,
  KIND.threadActivity,
  KIND.groupMetadata,
  KIND.groupMembers,
  KIND.threadGrant,
];

const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodeActivity = Schema.decodeOption(Schema.fromJsonString(TeamRelayThreadActivity));
const encodeProfile = Schema.encodeSync(ProfileContent);
const encodePayload = Schema.encodeSync(ThreadActionPayload);

const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });

/** NIP-92 `imeta` tags carry each attachment; the message text stays plain. */
const attachmentTag = (a: TeamRelayAttachment) => [
  "imeta",
  `x ${a.sha256}`,
  `m ${a.mime}`,
  `size ${a.size}`,
  `name ${a.name}`,
];

const attachmentsOf = (event: Pick<NostrEvent, "tags">): Array<TeamRelayAttachment> =>
  event.tags.flatMap((tag) => {
    if (tag[0] !== "imeta") return [];
    const fields = new Map(
      tag.slice(1).map((part) => {
        const space = part.indexOf(" ");
        return [part.slice(0, space), part.slice(space + 1)] as const;
      }),
    );
    const sha256 = fields.get("x");
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return [];
    return [
      {
        sha256,
        name: fields.get("name") ?? sha256.slice(0, 12),
        mime: fields.get("m") ?? "application/octet-stream",
        size: Number(fields.get("size") ?? 0) || 0,
      },
    ];
  });

const messageOf = (event: NostrEvent): TeamRelayChatMessage => ({
  id: event.id,
  author: event.pubkey,
  createdAt: event.created_at,
  content: event.content,
  edited: false,
  attachments: attachmentsOf(event),
});

const activityOf = (event: NostrEvent): TeamRelayThreadActivityEntry | null => {
  const activity = decodeActivity(event.content);
  return activity._tag === "Some"
    ? { id: event.id, author: event.pubkey, createdAt: event.created_at, activity: activity.value }
    : null;
};

/** The newest event per `d` tag (replaceable state such as 39000), NIP-01 order. */
const newestByD = (events: ReadonlyArray<NostrEvent>) => {
  const out = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = tagValue(event, "d") ?? "";
    const best = out.get(d);
    if (
      !best ||
      event.created_at > best.created_at ||
      (event.created_at === best.created_at && event.id < best.id)
    )
      out.set(d, event);
  }
  return out;
};

const randomId = (bytes: number) => bytesToHex(randomBytes(bytes));

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "channel";

interface ConfidentialEntry {
  readonly peer: string;
  readonly message: TeamRelayChatMessage;
}

interface Session {
  readonly key: string;
  readonly me: string;
  readonly secretKey: Uint8Array;
  readonly connection: RelayConnection;
  readonly scope: Scope.Closeable;
  open: boolean;
  /** Decrypted confidential DMs by rumor id; loaded once per session, then kept live. */
  readonly confidential: Map<string, ConfidentialEntry>;
  confidentialLoaded: boolean;
}

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const sockets = yield* TeamRelaySocket.TeamRelaySocket;
  const layerScope = yield* Effect.scope;
  const live = yield* PubSub.sliding<{ readonly session: Session; readonly event: NostrEvent }>(
    1024,
  );
  const lock = yield* Semaphore.make(1);
  let current: Session | null = null;

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));

  /** Adds a wrap's message to the session cache; returns it if it was new and authentic. */
  const remember = (session: Session, wrap: NostrEvent): ConfidentialEntry | null => {
    const rumor: Rumor | null = unwrapGiftWrap(session.secretKey, wrap);
    if (rumor === null || session.confidential.has(rumor.id)) return null;
    const peer = rumor.pubkey === session.me ? tagValue(rumor, "p") : rumor.pubkey;
    if (!peer) return null;
    const entry = {
      peer,
      message: {
        id: rumor.id,
        author: rumor.pubkey,
        createdAt: rumor.created_at,
        content: rumor.content,
        edited: false,
        attachments: [],
      },
    };
    session.confidential.set(rumor.id, entry);
    return entry;
  };

  /** Publishes this person's display name as a kind 0 profile so others can show it. */
  const publishProfile = Effect.fn("TeamRelayChat.publishProfile")(function* (
    connection: RelayConnection,
    secretKey: Uint8Array,
  ) {
    const identity = yield* relay.call("teamrelay.whoami", []).pipe(Effect.flatMap(decodeIdentity));
    const existing = yield* connection.query([
      { kinds: [KIND.profile], authors: [connection.pubkey], limit: 1 },
    ]);
    if (existing[0] && profileName(existing[0].content) === identity.displayName) return;
    yield* connection.publish(
      signEvent(secretKey, {
        kind: KIND.profile,
        created_at: yield* nowSeconds,
        tags: [],
        content: encodeProfile({ name: identity.displayName }),
      }),
    );
  });

  /** The open session for the current URL and key, reconnecting when either changed or it closed. */
  const session = lock.withPermits(1)(
    Effect.gen(function* () {
      const credentials = yield* relay.credentials;
      const key = `${credentials.url}|${credentials.pubkey}`;
      if (current && current.open && current.key === key) return current;
      if (current) yield* Scope.close(current.scope, Exit.void);
      current = null;
      const scope = yield* Scope.fork(layerScope);
      const opened = yield* Effect.gen(function* () {
        const wire = yield* sockets.open(credentials.url);
        const connection = yield* openRelayConnection(wire, credentials.url, credentials.secretKey);
        const created: Session = {
          key,
          me: connection.pubkey,
          secretKey: credentials.secretKey,
          connection,
          scope,
          open: true,
          confidential: new Map(),
          confidentialLoaded: false,
        };
        yield* connection.closed.pipe(
          Effect.andThen(Effect.sync(() => (created.open = false))),
          Effect.forkScoped,
        );
        const now = yield* nowSeconds;
        yield* connection.subscribe(
          "live",
          [
            { kinds: LIVE_KINDS, since: now },
            {
              kinds: [KIND.giftWrap],
              "#p": [connection.pubkey],
              since: now - WRAP_LOOKBACK_SECONDS,
            },
          ],
          (event) => PubSub.publish(live, { session: created, event }).pipe(Effect.asVoid),
        );
        // Best effort: chat works without a profile, others just see a short key.
        yield* publishProfile(connection, credentials.secretKey).pipe(Effect.ignore);
        return created;
      }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      current = opened;
      return opened;
    }),
  );

  const loadConfidential = Effect.fn("TeamRelayChat.loadConfidential")(function* (s: Session) {
    if (s.confidentialLoaded) return;
    const wraps = yield* s.connection.query([
      { kinds: [KIND.giftWrap], "#p": [s.me], limit: CONFIDENTIAL_LOAD_LIMIT },
    ]);
    for (const wrap of wraps) remember(s, wrap);
    s.confidentialLoaded = true;
  });

  const overview = Effect.gen(function* () {
    const s = yield* session;
    const [metadata, members, grants, profiles, recent, permissions] = yield* Effect.all(
      [
        s.connection.query([{ kinds: [KIND.groupMetadata] }]),
        s.connection.query([{ kinds: [KIND.groupMembers] }]),
        s.connection.query([{ kinds: [KIND.threadGrant], "#p": [s.me] }]),
        s.connection.query([{ kinds: [KIND.profile] }]),
        s.connection.query([{ kinds: [KIND.chat, KIND.threadActivity], limit: 300 }]),
        relay.myPermissions,
        loadConfidential(s),
      ],
      { concurrency: "unbounded" },
    );
    const lastActivity = new Map<string, number>();
    for (const event of recent) {
      const h = tagValue(event, "h");
      if (h) lastActivity.set(h, Math.max(lastActivity.get(h) ?? 0, event.created_at));
    }
    const membersByGroup = newestByD(members);
    const grantsByGroup = new Map<string, NostrEvent>();
    for (const grant of grants) {
      const h = tagValue(grant, "h");
      const best = h ? grantsByGroup.get(h) : undefined;
      if (h && (!best || grant.created_at > best.created_at)) grantsByGroup.set(h, grant);
    }
    const channels: Array<TeamRelayChatChannel> = [];
    for (const [groupId, meta] of newestByD(metadata)) {
      const memberKeys = membersByGroup.get(groupId)
        ? tagValues(membersByGroup.get(groupId)!, "p")
        : [];
      const grant = grantsByGroup.get(groupId);
      const level = grant
        ? (tagValue(grant, "level") as TeamRelayThreadShareLevel | undefined)
        : undefined;
      const kind = grant
        ? "t3_thread"
        : meta.tags.some((t) => t[0] === "dm")
          ? "dm"
          : meta.tags.some((t) => t[0] === "public")
            ? "public"
            : "private";
      if (grant && level === undefined) continue;
      channels.push({
        groupId,
        name: tagValue(meta, "name") ?? groupId,
        kind,
        member: memberKeys.includes(s.me),
        members: memberKeys,
        ...(level ? { level, owner: grant!.tags.some((t) => t[0] === "owner") } : {}),
        lastActivityAt: lastActivity.get(groupId) ?? meta.created_at,
      });
    }
    const peers = new Map<string, number>();
    for (const { peer, message } of s.confidential.values())
      peers.set(peer, Math.max(peers.get(peer) ?? 0, message.createdAt));
    const people = new Map<string, string>();
    for (const profile of [...profiles].sort((a, b) => a.created_at - b.created_at)) {
      const name = profileName(profile.content);
      if (name) people.set(profile.pubkey, name);
    }
    return {
      me: s.me,
      confidentialMode: permissions.confidentialMode,
      channels: channels.sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      confidentialPeers: [...peers]
        .map(([peer, lastActivityAt]) => ({ peer, lastActivityAt }))
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      people: [...people].map(([pubkey, displayName]) => ({ pubkey, displayName })),
    } satisfies TeamRelayChatOverview;
  }).pipe(Effect.withSpan("TeamRelayChat.overview"));

  /** Applies the newest edit by each message's own author. */
  const withEdits = Effect.fn("TeamRelayChat.withEdits")(function* (
    s: Session,
    messages: ReadonlyArray<TeamRelayChatMessage>,
  ) {
    if (messages.length === 0) return messages;
    const edits = yield* s.connection.query([
      { kinds: [KIND.messageEdit], "#d": messages.map((m) => m.id) },
    ]);
    const newest = new Map<string, NostrEvent>();
    for (const edit of edits) {
      const d = tagValue(edit, "d");
      const best = d ? newest.get(d) : undefined;
      if (d && (!best || edit.created_at > best.created_at)) newest.set(d, edit);
    }
    return messages.map((message) => {
      const edit = newest.get(message.id);
      return edit && edit.pubkey === message.author
        ? { ...message, content: edit.content, edited: true }
        : message;
    });
  });

  const history = Effect.fn("TeamRelayChat.history")(function* (input: TeamRelayChatHistoryInput) {
    const s = yield* session;
    const until = input.before === undefined ? {} : { until: input.before - 1 };
    if (input.conversation._tag === "confidential") {
      yield* loadConfidential(s);
      const peer = input.conversation.peer;
      const older = [...s.confidential.values()]
        .filter(
          (e) =>
            e.peer === peer && (input.before === undefined || e.message.createdAt < input.before),
        )
        .map((e) => e.message)
        .sort((a, b) => b.createdAt - a.createdAt);
      return {
        messages: older.slice(0, PAGE).reverse(),
        activity: [],
        hasMore: older.length > PAGE,
      } satisfies TeamRelayChatHistory;
    }
    const groupId = input.conversation.groupId;
    const [chat, activity] = yield* Effect.all(
      [
        s.connection.query([{ kinds: [KIND.chat], "#h": [groupId], limit: PAGE, ...until }]),
        s.connection.query([
          { kinds: [KIND.threadActivity], "#h": [groupId], limit: PAGE, ...until },
        ]),
      ],
      { concurrency: "unbounded" },
    );
    const messages = yield* withEdits(
      s,
      [...chat].sort((a, b) => a.created_at - b.created_at).map(messageOf),
    );
    return {
      messages,
      activity: [...activity]
        .sort((a, b) => a.created_at - b.created_at)
        .flatMap((event) => activityOf(event) ?? []),
      hasMore: chat.length >= PAGE || activity.length >= PAGE,
    } satisfies TeamRelayChatHistory;
  });

  const toEvents = (
    input: TeamRelayChatSubscribeInput,
    { session: s, event }: { readonly session: Session; readonly event: NostrEvent },
  ): ReadonlyArray<TeamRelayChatEvent> => {
    const onScreen =
      input.conversation === null ? null : teamRelayConversationKey(input.conversation);
    if (event.kind === KIND.giftWrap) {
      const entry = remember(s, event);
      if (!entry) return [];
      const key = teamRelayConversationKey({ _tag: "confidential", peer: entry.peer });
      return key === onScreen
        ? [{ _tag: "message", key, message: entry.message }]
        : [{ _tag: "ping", key, at: entry.message.createdAt }];
    }
    if (
      event.kind === KIND.groupMetadata ||
      event.kind === KIND.groupMembers ||
      event.kind === KIND.threadGrant
    )
      return [{ _tag: "overviewChanged" }];
    const groupId = tagValue(event, "h");
    if (!groupId) return [];
    const key = teamRelayConversationKey({ _tag: "group", groupId });
    if (key !== onScreen) {
      return event.kind === KIND.chat || event.kind === KIND.threadActivity
        ? [{ _tag: "ping", key, at: event.created_at }]
        : [];
    }
    switch (event.kind) {
      case KIND.chat:
        return [{ _tag: "message", key, message: messageOf(event) }];
      case KIND.messageEdit: {
        const original = tagValue(event, "d");
        return original
          ? [{ _tag: "message", key, message: { ...messageOf(event), id: original, edited: true } }]
          : [];
      }
      case KIND.deletion:
        return [{ _tag: "deleted", key, ids: tagValues(event, "e") }];
      case KIND.threadActivity: {
        const entry = activityOf(event);
        return entry ? [{ _tag: "activity", key, entry }] : [];
      }
      default:
        return [];
    }
  };

  const subscribe = (input: TeamRelayChatSubscribeInput) =>
    Stream.unwrap(
      session.pipe(
        Effect.map((s) =>
          Stream.fromPubSub(live).pipe(
            Stream.filter((item) => item.session === s),
            Stream.map((item) => toEvents(input, item)),
            Stream.flattenIterable,
            // The relay connection closing ends the stream; the client resubscribes.
            Stream.interruptWhen(s.connection.closed),
            Stream.concat(
              Stream.fail(
                new TeamRelayError({
                  reason: "unreachable",
                  detail: "The relay connection closed.",
                }),
              ),
            ),
          ),
        ),
      ),
    );

  const publishAs = Effect.fn("TeamRelayChat.publish")(function* (
    s: Session,
    draft: {
      readonly kind: number;
      readonly tags: ReadonlyArray<ReadonlyArray<string>>;
      readonly content: string;
    },
  ) {
    const event = signEvent(s.secretKey, { ...draft, created_at: yield* nowSeconds });
    yield* s.connection.publish(event);
    return event;
  });

  const act = Effect.fn("TeamRelayChat.act")(function* (action: TeamRelayChatAction) {
    const s = yield* session;
    switch (action._tag) {
      case "post": {
        if (action.content.trim() === "" && (action.attachments ?? []).length === 0)
          return yield* refused("Write a message or attach a file.");
        const event = yield* publishAs(s, {
          kind: KIND.chat,
          tags: [["h", action.groupId], ...(action.attachments ?? []).map(attachmentTag)],
          content: action.content,
        });
        return { eventId: event.id };
      }
      case "edit": {
        const event = yield* publishAs(s, {
          kind: KIND.messageEdit,
          tags: [
            ["h", action.groupId],
            ["d", action.eventId],
            ["e", action.eventId],
          ],
          content: action.content,
        });
        return { eventId: event.id };
      }
      case "delete": {
        const event = yield* publishAs(s, {
          kind: KIND.deletion,
          tags: [
            ["h", action.groupId],
            ["e", action.eventId],
          ],
          content: "",
        });
        return { eventId: event.id };
      }
      case "join":
      case "leave": {
        yield* publishAs(s, {
          kind: action._tag === "join" ? KIND.groupJoin : KIND.groupLeave,
          tags: [["h", action.groupId]],
          content: "",
        });
        return { groupId: action.groupId };
      }
      case "createChannel": {
        const groupId = `${slug(action.name)}-${randomId(3)}`;
        yield* publishAs(s, {
          kind: KIND.groupCreate,
          tags: [["h", groupId], ["name", action.name], ...(action.private ? [["private"]] : [])],
          content: "",
        });
        return { groupId };
      }
      case "startDm": {
        const people = [...new Set(action.people.filter((p) => p !== s.me))];
        if (people.length === 0) return yield* refused("Pick at least one person.");
        const wanted = [s.me, ...people].sort().join(",");
        const existing = (yield* overview).channels.find(
          (c) => c.kind === "dm" && c.member && [...c.members].sort().join(",") === wanted,
        );
        if (existing) return { groupId: existing.groupId };
        const groupId = `dm-${randomId(12)}`;
        yield* publishAs(s, {
          kind: KIND.groupCreate,
          tags: [["h", groupId], ["dm"], ...people.map((p) => ["p", p])],
          content: "",
        });
        return { groupId };
      }
      case "sendConfidential": {
        // The relay refuses wraps without confidential mode too; checking first sends nothing at all.
        const permissions = yield* relay.myPermissions;
        if (!permissions.confidentialMode)
          return yield* refused("Confidential mode is off for you. Ask an Admin for it.");
        const { rumor, wraps } = giftWrapDm({
          senderKey: s.secretKey,
          recipient: action.peer,
          content: action.content,
          now: yield* nowSeconds,
        });
        for (const wrap of wraps) yield* s.connection.publish(wrap);
        s.confidential.set(rumor.id, {
          peer: action.peer,
          message: {
            id: rumor.id,
            author: s.me,
            createdAt: rumor.created_at,
            content: rumor.content,
            edited: false,
            attachments: [],
          },
        });
        return { eventId: rumor.id };
      }
      case "upload": {
        const bytes = new Uint8Array(Buffer.from(action.dataBase64, "base64"));
        if (bytes.length === 0) return yield* refused("The file is empty.");
        if (bytes.length > TEAM_RELAY_MAX_UPLOAD_BYTES)
          return yield* refused("Files sent from here are at most 8 MB.");
        const uploaded = yield* relay.blossomUpload({
          groupId: action.groupId,
          bytes,
          mime: action.mime,
        });
        return {
          attachment: {
            sha256: uploaded.sha256,
            name: action.name,
            mime: action.mime || "application/octet-stream",
            size: uploaded.size,
          },
        };
      }
      case "download": {
        const file = yield* relay.blossomDownload(action.sha256);
        if (file.bytes.length > TEAM_RELAY_MAX_UPLOAD_BYTES)
          return yield* refused("This file is too large to open here.");
        return {
          file: { mime: file.mime, dataBase64: Buffer.from(file.bytes).toString("base64") },
        };
      }
      case "threadAction": {
        const payload = {
          ...(action.text === undefined ? {} : { text: action.text }),
          ...(action.requestId === undefined ? {} : { requestId: action.requestId }),
          ...(action.decision === undefined ? {} : { decision: action.decision }),
        };
        const event = yield* publishAs(s, {
          kind: KIND.threadAction,
          tags: [
            ["h", action.groupId],
            ["action", action.action],
          ],
          content: encodePayload(payload),
        });
        return { eventId: event.id };
      }
    }
  });

  return TeamRelayChat.of({ overview, history, subscribe, act });
});

export const layer = Layer.effect(TeamRelayChat, make);
