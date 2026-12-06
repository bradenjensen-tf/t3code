/**
 * Shared T3 threads, host side (team-relay docs/thread-share.md). A collaborator's kind 4010 runs
 * only after this server checks it against the newest relay-signed grant itself: the relay checks
 * too, but this is what stops a compromised relay from raising anyone's level here.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import {
  CommandId,
  MessageId,
  RuntimeRequestId,
  TeamRelayError,
  TeamRelayIdentity,
  TeamRelayPeople,
  TeamRelayGroup,
  TeamRelayOrgSettings,
  TeamRelayThreadActivity,
  ThreadId,
  type OrchestrationV2StoredEvent,
  type TeamRelayThreadShareAction,
  type TeamRelayThreadShareLevel,
  type TeamRelayThreadSharing,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  authorizeThreadAction,
  KIND,
  publicKeyOf,
  signEvent,
  tagValue,
  ThreadActionPayload,
  type NostrEvent,
} from "./nostr.ts";
import { openRelayConnection, type RelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";

export class TeamRelayHost extends Context.Service<
  TeamRelayHost,
  {
    readonly sharing: (threadId: ThreadId) => Effect.Effect<TeamRelayThreadSharing, TeamRelayError>;
    readonly shareAction: (
      action: TeamRelayThreadShareAction,
    ) => Effect.Effect<void, TeamRelayError>;
    /** Connects the host when this server has shared threads, and keeps it connected. */
    readonly start: Effect.Effect<void>;
    /** One connect attempt, for `start` and tests. */
    readonly connect: Effect.Effect<void, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayHost") {}

const HOST_KEY_SECRET = "team-relay-host-key";
const HOST_NAME = "T3 Code";
/** Mirrored text is capped; collaborators read the rest on the owner's screen. */
const MIRROR_TEXT_LIMIT = 16 * 1024;
const HANDLED_LIMIT = 2048;

const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodeHosts = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ pubkey: Schema.String })),
);
const decodeShares = Schema.decodeUnknownEffect(
  Schema.Struct({
    shares: Schema.Array(
      Schema.Struct({
        subjectType: Schema.Literals(["person", "group", "channel"]),
        subjectId: Schema.String,
        level: Schema.Literals(["view", "comment", "suggest", "prompt", "full"]),
      }),
    ),
    people: Schema.Array(
      Schema.Struct({
        personId: Schema.String,
        level: Schema.Literals(["view", "comment", "suggest", "prompt", "full"]),
      }),
    ),
  }),
);
const decodePeople = Schema.decodeUnknownEffect(TeamRelayPeople);
const decodeGroups = Schema.decodeUnknownEffect(Schema.Array(TeamRelayGroup));
const decodeSettings = Schema.decodeUnknownEffect(TeamRelayOrgSettings);
const decodePayload = Schema.decodeOption(ThreadActionPayload);
const encodeActivity = Schema.encodeSync(Schema.fromJsonString(TeamRelayThreadActivity));

const isTeamRelayError = Schema.is(TeamRelayError);

/** The thread's channel id: stable for this host and thread, and says nothing about the thread. */
export const threadGroupId = (hostPubkey: string, threadId: string) =>
  `t3-${bytesToHex(sha256(new TextEncoder().encode(`${hostPubkey}:${threadId}`))).slice(0, 40)}`;

interface HostSession {
  readonly key: string;
  readonly connection: RelayConnection;
  readonly scope: Scope.Closeable;
  readonly relayPubkey: string;
  open: boolean;
  readonly threads: Map<string, ThreadId>;
  readonly grants: Map<string, Array<NostrEvent>>;
  readonly handled: Set<string>;
  readonly mirrored: Set<string>;
}

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const sockets = yield* TeamRelaySocket.TeamRelaySocket;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let current: HostSession | null = null;

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));
  const failed = (detail: string) => () => new TeamRelayError({ reason: "failed", detail });

  const hostKey = secrets
    .getOrCreateRandom(HOST_KEY_SECRET, 32)
    .pipe(Effect.mapError(failed("The host key could not be read.")));

  /** Registers the host key under this server's person, once (`teamrelay.registerhost`). */
  const ensureRegistered = Effect.fn("TeamRelayHost.ensureRegistered")(function* () {
    const key = yield* hostKey;
    const pubkey = publicKeyOf(key);
    const hosts = yield* relay
      .call("teamrelay.listhosts", [])
      .pipe(Effect.flatMap(decodeHosts), Effect.mapError(asRelayError("host list")));
    if (hosts.some((host) => host.pubkey === pubkey)) return;
    const identity = yield* relay
      .call("teamrelay.whoami", [])
      .pipe(Effect.flatMap(decodeIdentity), Effect.mapError(asRelayError("identity")));
    const proof = signEvent(key, {
      kind: KIND.httpAuth,
      created_at: yield* nowSeconds,
      tags: [["t3_host", identity.personId]],
      content: "",
    });
    yield* relay.call("teamrelay.registerhost", [pubkey, HOST_NAME, proof]);
  });

  const report = Effect.fn("TeamRelayHost.report")(
    function* (session: HostSession, groupId: string, activity: TeamRelayThreadActivity) {
      const key = yield* hostKey;
      yield* session.connection.publish(
        signEvent(key, {
          kind: KIND.threadActivity,
          created_at: yield* nowSeconds,
          tags: [["h", groupId]],
          content: encodeActivity(activity),
        }),
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const commandId = (label: string) =>
    CommandId.make(`server:team-relay:${label}:${bytesToHex(randomBytes(12))}`);

  /** Does what an allowed action asks; the level was checked before this runs. */
  const execute = Effect.fn("TeamRelayHost.execute")(function* (
    threadId: ThreadId,
    action: NonNullable<ReturnType<typeof authorizeThreadAction>["action"]>,
    event: NostrEvent,
  ) {
    const payload: typeof ThreadActionPayload.Type = Option.getOrElse(
      decodePayload(event.content),
      () => ({}),
    );
    switch (action) {
      case "view":
      case "view_diffs":
      case "comment":
        return { outcome: "done" as const };
      case "send_prompt": {
        const text = payload.text?.trim();
        if (!text) return { outcome: "refused" as const, reason: "empty prompt" };
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "server",
          commandId: commandId("prompt"),
          threadId,
          messageId: MessageId.make(`team-relay:${event.id}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        return { outcome: "done" as const };
      }
      case "interrupt":
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: commandId("stop"),
          threadId,
          reason: "Stopped by a collaborator",
        });
        return { outcome: "done" as const };
      case "answer_approval": {
        if (!payload.requestId || !payload.decision)
          return { outcome: "refused" as const, reason: "name the request and a decision" };
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: commandId("respond"),
          threadId,
          requestId: RuntimeRequestId.make(payload.requestId),
          decision: payload.decision,
        });
        return { outcome: "done" as const };
      }
      case "change_settings":
      case "manage_sharing":
        return { outcome: "unsupported" as const };
    }
  });

  /** Collaborator actions and the grants that cover them, in the order the relay sent them. */
  const onRelayEvent = (session: HostSession) => (event: NostrEvent) =>
    Effect.gen(function* () {
      const groupId = tagValue(event, "h");
      if (!groupId) return;
      if (event.kind === KIND.threadGrant) {
        const grants = session.grants.get(groupId) ?? [];
        grants.push(event);
        session.grants.set(groupId, grants);
        return;
      }
      if (event.kind !== KIND.threadAction) return;
      const threadId = session.threads.get(groupId);
      if (!threadId || session.handled.has(event.id)) return;
      session.handled.add(event.id);
      if (session.handled.size > HANDLED_LIMIT)
        session.handled.delete(session.handled.values().next().value!);
      // Answering waits for the relay's OK, which this reader fiber delivers: run it beside it.
      yield* handleAction(session, groupId, threadId, event).pipe(Effect.forkIn(session.scope));
    });

  const handleAction = Effect.fn("TeamRelayHost.handleAction")(function* (
    session: HostSession,
    groupId: string,
    threadId: ThreadId,
    event: NostrEvent,
  ) {
    const verdict = authorizeThreadAction({
      action: event,
      grants: session.grants.get(groupId) ?? [],
      relayPubkey: session.relayPubkey,
      threadId: groupId,
      now: yield* nowSeconds,
    });
    if (verdict.decision !== "allow" || verdict.action === undefined) {
      const reason =
        verdict.decision === "queued_for_owner"
          ? "suggestions aren't supported by this host yet"
          : `refused: ${verdict.reason ?? (verdict.level ? `a ${verdict.level} share can't do that` : "not allowed")}`;
      yield* Effect.logInfo("team relay: refused a thread action").pipe(
        Effect.annotateLogs({ reason: verdict.reason ?? verdict.decision }),
      );
      return yield* report(session, groupId, {
        _tag: "actionResult",
        actionId: event.id,
        outcome: verdict.decision === "queued_for_owner" ? "unsupported" : "refused",
        reason,
      });
    }
    const result = yield* execute(threadId, verdict.action, event).pipe(
      Effect.orElseSucceed(() => ({
        outcome: "refused" as const,
        reason: "the thread refused it",
      })),
    );
    yield* report(session, groupId, { _tag: "actionResult", actionId: event.id, ...result });
  });

  const resubscribe = (session: HostSession) =>
    session.threads.size === 0
      ? Effect.void
      : session.connection
          .subscribe(
            "actions",
            [{ kinds: [KIND.threadAction, KIND.threadGrant], "#h": [...session.threads.keys()] }],
            onRelayEvent(session),
          )
          .pipe(Scope.provide(session.scope));

  /** The parts of a thread collaborators see: finished messages, run states and requests. */
  const mirrorOf = (
    session: HostSession,
    stored: OrchestrationV2StoredEvent,
  ): TeamRelayThreadActivity | null => {
    const event = stored.event;
    switch (event.type) {
      case "message.updated": {
        const message = event.payload;
        if (message.streaming || session.mirrored.has(message.id)) return null;
        session.mirrored.add(message.id);
        return {
          _tag: "message",
          messageId: message.id,
          role: message.role,
          text: message.text.slice(0, MIRROR_TEXT_LIMIT),
          truncated: message.text.length > MIRROR_TEXT_LIMIT,
        };
      }
      case "run.updated":
        return { _tag: "run", runId: event.payload.id, status: event.payload.status };
      case "runtime-request.updated":
        return {
          _tag: "request",
          requestId: event.payload.id,
          kind: event.payload.kind,
          status: event.payload.status,
        };
      default:
        return null;
    }
  };

  const mirrorThread = Effect.fn("TeamRelayHost.mirror")(
    function* (session: HostSession, groupId: string, threadId: ThreadId) {
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
        Stream.map((stored) => mirrorOf(session, stored)),
        Stream.filter((activity): activity is TeamRelayThreadActivity => activity !== null),
        Stream.runForEach((activity) => report(session, groupId, activity)),
      );
    },
    (effect) => Effect.ignore(effect),
  );
  const mirror = (session: HostSession, groupId: string, threadId: ThreadId) =>
    mirrorThread(session, groupId, threadId).pipe(Effect.forkIn(session.scope), Effect.asVoid);

  const asRelayError = (what: string) => (error: unknown) =>
    isTeamRelayError(error)
      ? error
      : new TeamRelayError({ reason: "failed", detail: `The relay's ${what} was not understood.` });

  /** The host session, opening it when needed. Refused when the host key isn't registered. */
  const session = lock.withPermits(1)(
    Effect.gen(function* () {
      const credentials = yield* relay.credentials;
      const key = yield* hostKey;
      const sessionKey = `${credentials.url}|${publicKeyOf(key)}`;
      if (current && current.open && current.key === sessionKey) return current;
      if (current) yield* Scope.close(current.scope, Exit.void);
      current = null;
      const relayPubkey = yield* relay.relayPubkey;
      const scope = yield* Scope.fork(layerScope);
      const opened = yield* Effect.gen(function* () {
        const wire = yield* sockets.open(credentials.url);
        const connection = yield* openRelayConnection(wire, credentials.url, key);
        const created: HostSession = {
          key: sessionKey,
          connection,
          scope,
          relayPubkey,
          open: true,
          threads: new Map(),
          grants: new Map(),
          handled: new Set(),
          mirrored: new Set(),
        };
        yield* connection.closed.pipe(
          Effect.andThen(Effect.sync(() => (created.open = false))),
          Effect.forkScoped,
        );
        const creations = yield* connection.query([
          { kinds: [KIND.groupCreate], authors: [connection.pubkey] },
        ]);
        for (const creation of creations) {
          const groupId = tagValue(creation, "h");
          const threadId = tagValue(creation, "t3_thread_ref");
          if (groupId && threadId) created.threads.set(groupId, ThreadId.make(threadId));
        }
        yield* resubscribe(created);
        for (const [groupId, threadId] of created.threads)
          yield* mirror(created, groupId, threadId);
        return created;
      }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      current = opened;
      return opened;
    }),
  );

  /** Creates the thread's channel on first share and starts mirroring it. */
  const ensureThread = Effect.fn("TeamRelayHost.ensureThread")(function* (threadId: ThreadId) {
    yield* ensureRegistered();
    const s = yield* session;
    const groupId = threadGroupId(s.connection.pubkey, threadId);
    if (s.threads.has(groupId)) return groupId;
    const shell = yield* orchestrator
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("The thread could not be read.")));
    if (shell === null)
      return yield* new TeamRelayError({ reason: "failed", detail: "No such thread." });
    const key = yield* hostKey;
    yield* s.connection.publish(
      signEvent(key, {
        kind: KIND.groupCreate,
        created_at: yield* nowSeconds,
        tags: [
          ["h", groupId],
          ["name", shell.title.slice(0, 120) || "T3 thread"],
          ["t3_thread"],
          ["t3_thread_ref", threadId],
        ],
        content: "",
      }),
    );
    s.threads.set(groupId, threadId);
    yield* resubscribe(s);
    yield* mirror(s, groupId, threadId);
    return groupId;
  });

  const sharing = Effect.fn("TeamRelayHost.sharing")(function* (threadId: ThreadId) {
    const groupId = threadGroupId(publicKeyOf(yield* hostKey), threadId);
    const listed = yield* relay.call("teamrelay.listthreadshares", [groupId]).pipe(
      Effect.flatMap(decodeShares),
      Effect.asSome,
      Effect.catch((error) =>
        isTeamRelayError(error) && error.status === 404
          ? Effect.succeedNone
          : Effect.fail(asRelayError("share list")(error)),
      ),
    );
    // Only Admins can list people, groups and org settings; everyone else types an id.
    const [people, groups, orgSettings] = yield* Effect.all(
      [
        relay.call("teamrelay.listpeople", []).pipe(Effect.flatMap(decodePeople), Effect.option),
        relay.call("teamrelay.listgroups", []).pipe(Effect.flatMap(decodeGroups), Effect.option),
        relay
          .call("teamrelay.getorgsettings", [])
          .pipe(Effect.flatMap(decodeSettings), Effect.option),
      ],
      { concurrency: "unbounded" },
    );
    const names = new Map(
      Option.getOrElse(people, () => []).map((p) => [p.id, p.displayName] as const),
    );
    return {
      groupId: Option.isSome(listed) ? groupId : null,
      shares: Option.isSome(listed) ? listed.value.shares : [],
      people: Option.isSome(listed)
        ? listed.value.people.map((p) => ({ ...p, displayName: names.get(p.personId) ?? null }))
        : [],
      candidates: {
        people: Option.getOrElse(people, () => [])
          .filter((p) => p.status === "active")
          .map((p) => ({ id: p.id, displayName: p.displayName })),
        groups: Option.getOrElse(groups, () => []).map((g) => ({ id: g.id, name: g.name })),
      },
      caps: Option.isSome(orgSettings) ? orgSettings.value.threadShareCaps : null,
    } satisfies TeamRelayThreadSharing;
  });

  const shareAction = Effect.fn("TeamRelayHost.shareAction")(function* (
    action: TeamRelayThreadShareAction,
  ) {
    if (action._tag === "share") {
      const groupId = yield* ensureThread(action.threadId);
      yield* relay.call("teamrelay.sharethread", [
        groupId,
        action.subjectType,
        action.subjectId,
        action.level satisfies TeamRelayThreadShareLevel,
      ]);
      return;
    }
    const groupId = threadGroupId(publicKeyOf(yield* hostKey), action.threadId);
    yield* relay.call("teamrelay.unsharethread", [groupId, action.subjectType, action.subjectId]);
  });

  const connect = session.pipe(Effect.asVoid, Effect.withSpan("TeamRelayHost.connect"));

  /**
   * Keeps the host connected while the Labs flag is on: reconnects after a drop, backing off up
   * to five minutes. A server that never shared a thread has an unregistered key, which the
   * relay refuses at sign-in, so it retries only at the slowest pace.
   */
  const start = Effect.gen(function* () {
    const enabled = settings.getSettings.pipe(
      Effect.map((s) => s.teamRelayEnabled && s.teamRelayUrl.trim() !== ""),
      Effect.orElseSucceed(() => false),
    );
    const attempt = Effect.gen(function* () {
      if (!(yield* enabled)) return yield* Effect.fail("off" as const);
      const s = yield* session;
      yield* s.connection.closed;
      return yield* Effect.fail("closed" as const);
    });
    yield* attempt.pipe(
      Effect.retry(
        Schedule.min([Schedule.exponential("30 seconds"), Schedule.spaced("5 minutes")]),
      ),
      Effect.ignore,
      Effect.forkIn(layerScope),
    );
  });

  return TeamRelayHost.of({ sharing, shareAction, start, connect });
});

export const layer = Layer.effect(TeamRelayHost, make);
