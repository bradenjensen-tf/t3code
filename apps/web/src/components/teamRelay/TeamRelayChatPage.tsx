import { LegendList } from "@legendapp/list/react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  teamRelayConversationKey,
  teamRelayThreadActionAllowed,
  type EnvironmentId,
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
  type TeamRelayThreadActivityEntry,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { HashIcon, LockIcon, MessagesSquareIcon, PaperclipIcon, UsersIcon } from "lucide-react";
import { useRef, useState } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { SHARE_LEVEL_LABELS } from "../settings/teamRelayCommon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Textarea } from "../ui/textarea";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { useTeamRelayChatEnvironmentId } from "./teamRelayAvailability";
import {
  displayName,
  mergeConversation,
  parseConversationKey,
  pendingRequests,
  readFileAsBase64,
  saveBase64File,
  type TeamRelayTimelineItem,
} from "./teamRelayChat.logic";

/**
 * Team Relay chat: channels, DMs, confidential DMs and threads shared with this person. Messages
 * reach the browser only for the conversation on screen; the rest send a small ping.
 */
export function TeamRelayChatPage() {
  const gt = useGT();
  const environmentId = useTeamRelayChatEnvironmentId();
  return (
    <SidebarInset
      {...workspaceAreaProps("team-relay", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          <WorkspaceBreadcrumb ariaLabel={gt`Team Relay breadcrumb`}>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Team Relay</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        {environmentId === null ? (
          <p className="p-6 text-muted-foreground text-sm">
            {gt`Team Relay is off. Turn it on in Settings → Labs, then set the relay URL in Settings → Team Relay.`}
          </p>
        ) : (
          <TeamRelayChat key={environmentId} environmentId={environmentId} />
        )}
      </div>
    </SidebarInset>
  );
}

function TeamRelayChat({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { readonly c?: string };
  const conversation = parseConversationKey(search.c);
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
    messages,
  );
  const select = (next: TeamRelayConversation) =>
    void navigate({ to: "/team-relay", search: { c: teamRelayConversationKey(next) } });

  if (overview.data === null) {
    return (
      <p className="p-6 text-muted-foreground text-sm" role={overview.error ? "alert" : undefined}>
        {overview.error
          ? (teamRelayFailure(overview.failure) ?? overview.error)
          : gt`Connecting to the relay…`}
      </p>
    );
  }
  const data = overview.data;
  return (
    <div className="flex min-h-0 flex-1">
      <ConversationList
        environmentId={environmentId}
        overview={data}
        selected={conversation}
        onSelect={select}
      />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col border-l">
        {conversation === null ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground text-sm">
            <MessagesSquareIcon aria-hidden className="size-8 opacity-50" />
            <T>Pick a channel or conversation.</T>
          </div>
        ) : (
          <ConversationPane
            key={teamRelayConversationKey(conversation)}
            environmentId={environmentId}
            overview={data}
            conversation={conversation}
          />
        )}
      </main>
    </div>
  );
}

function useChatAction(environmentId: EnvironmentId) {
  const gt = useGT();
  const run = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Team Relay chat",
    reportFailure: false,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (input: TeamRelayChatAction) => {
    setBusy(true);
    setFailure(null);
    const result = await run({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") return result.value;
    setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    return null;
  };
  return { act, failure, busy, setFailure };
}

function ConversationList({
  environmentId,
  overview,
  selected,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly selected: TeamRelayConversation | null;
  readonly onSelect: (conversation: TeamRelayConversation) => void;
}) {
  const gt = useGT();
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({
      environmentId,
      input: { conversation: selected },
    }),
  );
  const { act, failure, busy } = useChatAction(environmentId);
  const [newChannel, setNewChannel] = useState("");
  const selectedKey = selected ? teamRelayConversationKey(selected) : null;
  const pings = live.data?.pings ?? {};
  const unread = (key: string, lastActivityAt: number) =>
    key !== selectedKey && (pings[key] ?? 0) > lastActivityAt;
  const others = overview.people.filter((person) => person.pubkey !== overview.me);
  const nameOf = (channel: TeamRelayChatChannel) =>
    channel.kind === "dm"
      ? channel.members
          .filter((member) => member !== overview.me)
          .map((member) => displayName(member, overview.people))
          .join(", ") || channel.name
      : channel.name;
  const sections = [
    { title: gt`Channels`, kinds: ["public", "private"] },
    { title: gt`Direct messages`, kinds: ["dm"] },
    { title: gt`Shared threads`, kinds: ["t3_thread"] },
  ] as const;

  const createChannel = async () => {
    const name = newChannel.trim();
    if (!name) return;
    const result = await act({ _tag: "createChannel", name, private: false });
    if (result?.groupId) {
      setNewChannel("");
      onSelect({ _tag: "group", groupId: result.groupId });
    }
  };
  const startDm = async (pubkey: string, confidential: boolean) => {
    if (confidential) return onSelect({ _tag: "confidential", peer: pubkey });
    const result = await act({ _tag: "startDm", people: [pubkey] });
    if (result?.groupId) onSelect({ _tag: "group", groupId: result.groupId });
  };

  return (
    <nav
      className="flex w-64 shrink-0 flex-col gap-4 overflow-y-auto p-3"
      aria-label={gt`Conversations`}
    >
      {sections.map((section) => {
        const channels = overview.channels.filter((channel) =>
          (section.kinds as ReadonlyArray<string>).includes(channel.kind),
        );
        if (channels.length === 0 && section.kinds[0] === "t3_thread") return null;
        return (
          <div key={section.title} className="grid gap-0.5">
            <p className="px-2 pb-1 font-medium text-muted-foreground text-xs">{section.title}</p>
            {channels.map((channel) => {
              const key = `g:${channel.groupId}`;
              return (
                <ListButton
                  key={key}
                  active={key === selectedKey}
                  unread={unread(key, channel.lastActivityAt)}
                  icon={channel.kind === "dm" ? <UsersIcon /> : <HashIcon />}
                  label={nameOf(channel)}
                  onClick={() => onSelect({ _tag: "group", groupId: channel.groupId })}
                />
              );
            })}
          </div>
        );
      })}
      {overview.confidentialMode || overview.confidentialPeers.length > 0 ? (
        <div className="grid gap-0.5">
          <p className="px-2 pb-1 font-medium text-muted-foreground text-xs">{gt`Confidential`}</p>
          {overview.confidentialPeers.map((peer) => {
            const key = `c:${peer.peer}`;
            return (
              <ListButton
                key={key}
                active={key === selectedKey}
                unread={unread(key, peer.lastActivityAt)}
                icon={<LockIcon />}
                label={displayName(peer.peer, overview.people)}
                onClick={() => onSelect({ _tag: "confidential", peer: peer.peer })}
              />
            );
          })}
        </div>
      ) : null}
      <div className="mt-auto grid gap-2 border-t pt-3">
        <div className="flex gap-1">
          <Input
            size="sm"
            aria-label={gt`New channel name`}
            placeholder={gt`New channel`}
            value={newChannel}
            onChange={(event) => setNewChannel(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void createChannel();
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !newChannel.trim()}
            onClick={() => void createChannel()}
          >
            <T context="verb, create a channel">Create</T>
          </Button>
        </div>
        <PersonSelect
          label={gt`Message someone`}
          people={others}
          disabled={busy}
          onPick={(pubkey) => void startDm(pubkey, false)}
        />
        {overview.confidentialMode ? (
          <PersonSelect
            label={gt`Confidential message`}
            people={others}
            disabled={busy}
            onPick={(pubkey) => void startDm(pubkey, true)}
          />
        ) : null}
        {failure ? (
          <p className="text-destructive text-xs" role="alert">
            {failure}
          </p>
        ) : null}
      </div>
    </nav>
  );
}

function PersonSelect({
  label,
  people,
  disabled,
  onPick,
}: {
  readonly label: string;
  readonly people: ReadonlyArray<{ readonly pubkey: string; readonly displayName: string }>;
  readonly disabled: boolean;
  readonly onPick: (pubkey: string) => void;
}) {
  return (
    <Select
      value=""
      disabled={disabled || people.length === 0}
      onValueChange={(value) => {
        if (value) onPick(value as string);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {people.map((person) => (
          <SelectItem key={person.pubkey} value={person.pubkey}>
            {person.displayName}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function ListButton({
  active,
  unread,
  icon,
  label,
  onClick,
}: {
  readonly active: boolean;
  readonly unread: boolean;
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm hover:bg-accent [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:opacity-60",
        active && "bg-accent",
        unread && "font-semibold",
      )}
      onClick={onClick}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );
}

function ConversationPane({
  environmentId,
  overview,
  conversation,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly conversation: TeamRelayConversation;
}) {
  const gt = useGT();
  const messages = useMessages();
  const newest = useEnvironmentQuery(
    teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation } }),
  );
  const fetchPage = useAtomCommand(teamRelayEnvironment.chatHistoryPage, {
    label: "Team Relay history",
    reportFailure: false,
  });
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const { act, failure, busy, setFailure } = useChatAction(environmentId);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [pending, setPending] = useState<ReadonlyArray<TeamRelayAttachment>>([]);
  const [promptMode, setPromptMode] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const channel =
    conversation._tag === "group"
      ? overview.channels.find((candidate) => candidate.groupId === conversation.groupId)
      : undefined;
  const confidential = conversation._tag === "confidential";
  const thread = channel?.kind === "t3_thread" ? channel : undefined;
  const level = thread ? (thread.owner ? "full" : (thread.level ?? "view")) : null;
  const can = (action: Parameters<typeof teamRelayThreadActionAllowed>[1]) =>
    level !== null && teamRelayThreadActionAllowed(level, action);
  const pages = newest.data ? [newest.data, ...older] : older;
  const items = mergeConversation(pages, live.data);
  const lastPage = older.at(-1) ?? newest.data;
  const hasMore = lastPage?.hasMore === true;
  const title = confidential
    ? displayName(conversation.peer, overview.people)
    : channel?.kind === "dm"
      ? channel.members
          .filter((member) => member !== overview.me)
          .map((member) => displayName(member, overview.people))
          .join(", ")
      : (channel?.name ?? conversation.groupId);

  const loadOlder = async () => {
    const oldest = items.find((item) => item.kind === "message");
    if (!hasMore || loadingOlder || !oldest || oldest.kind !== "message") return;
    setLoadingOlder(true);
    const result = await fetchPage({
      environmentId,
      input: { conversation, before: oldest.message.createdAt },
    });
    setLoadingOlder(false);
    if (result._tag === "Success") setOlder((pages) => [...pages, result.value]);
  };

  const send = async () => {
    const content = draft.trim();
    if (!content && pending.length === 0) return;
    let ok: unknown = null;
    if (editing !== null && conversation._tag === "group") {
      ok = await act({ _tag: "edit", groupId: conversation.groupId, eventId: editing, content });
    } else if (conversation._tag === "confidential") {
      ok = await act({ _tag: "sendConfidential", peer: conversation.peer, content });
    } else if (thread && promptMode) {
      ok = await act({
        _tag: "threadAction",
        groupId: conversation.groupId,
        action: "send_prompt",
        text: content,
      });
    } else {
      ok = await act({
        _tag: "post",
        groupId: conversation.groupId,
        content,
        ...(pending.length > 0 ? { attachments: pending } : {}),
      });
    }
    if (ok === null) return;
    setDraft("");
    setEditing(null);
    setPending([]);
  };

  const attach = async (file: File) => {
    if (conversation._tag !== "group") return;
    if (file.size > TEAM_RELAY_MAX_UPLOAD_BYTES) {
      setFailure(gt`Files can be up to 8 MB.`);
      return;
    }
    const result = await act({
      _tag: "upload",
      groupId: conversation.groupId,
      name: file.name,
      mime: file.type || "application/octet-stream",
      dataBase64: await readFileAsBase64(file),
    });
    if (result?.attachment) setPending((current) => [...current, result.attachment!]);
  };

  const download = async (attachment: TeamRelayAttachment) => {
    const result = await act({ _tag: "download", sha256: attachment.sha256 });
    if (result?.file) saveBase64File(attachment.name, result.file.mime, result.file.dataBase64);
  };

  const requests = thread ? pendingRequests(items) : [];
  const canWrite = thread ? can("comment") : true;

  return (
    <>
      <div className="flex min-h-11 items-center gap-2 border-b px-4 py-2">
        <h2 className="truncate font-medium text-sm">{title}</h2>
        {confidential ? (
          <Badge variant="outline">
            <LockIcon aria-hidden className="size-3" />
            <T>End-to-end encrypted</T>
          </Badge>
        ) : null}
        {level ? <Badge variant="outline">{messages(SHARE_LEVEL_LABELS[level])}</Badge> : null}
        <div className="flex-1" />
        {thread && can("interrupt") ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void act({ _tag: "threadAction", groupId: thread.groupId, action: "interrupt" })
            }
          >
            <T context="stop the running agent">Stop</T>
          </Button>
        ) : null}
        {channel && channel.kind === "public" && !channel.member ? (
          <Button
            size="xs"
            disabled={busy}
            onClick={() => void act({ _tag: "join", groupId: channel.groupId })}
          >
            <T context="join a chat channel">Join</T>
          </Button>
        ) : null}
        {channel && channel.member && channel.kind !== "t3_thread" && channel.kind !== "dm" ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void act({ _tag: "leave", groupId: channel.groupId })}
          >
            <T context="leave a chat channel">Leave</T>
          </Button>
        ) : null}
      </div>
      {channel?.kind === "dm" ? (
        <p className="border-b bg-muted/40 px-4 py-1.5 text-muted-foreground text-xs">
          {gt`Your org can read standard DMs. Retention and legal holds apply.`}
        </p>
      ) : null}
      <div className="min-h-0 flex-1">
        {newest.isPending && newest.data === null ? (
          <p className="p-4 text-muted-foreground text-sm">{gt`Loading…`}</p>
        ) : items.length === 0 ? (
          <p className="p-4 text-muted-foreground text-sm">{gt`No messages yet.`}</p>
        ) : (
          <LegendList
            data={items}
            keyExtractor={(item) => item.id}
            estimatedItemSize={56}
            alignItemsAtEnd
            maintainScrollAtEnd
            maintainVisibleContentPosition
            initialScrollIndex={items.length - 1}
            onStartReached={() => void loadOlder()}
            style={{ height: "100%" }}
            aria-label={gt`Messages`}
            renderItem={({ item }) => (
              <TimelineRow
                item={item}
                overview={overview}
                own={item.kind === "message" && item.message.author === overview.me}
                editable={conversation._tag === "group" && !thread}
                onEdit={(id, content) => {
                  setEditing(id);
                  setDraft(content);
                }}
                onDelete={(id) =>
                  conversation._tag === "group" &&
                  void act({ _tag: "delete", groupId: conversation.groupId, eventId: id })
                }
                onDownload={(attachment) => void download(attachment)}
              />
            )}
          />
        )}
      </div>
      {requests.length > 0 && can("answer_approval") ? (
        <div className="grid gap-1 border-t px-4 py-2">
          {requests.map((request) => (
            <div key={request.requestId} className="flex items-center gap-2 text-sm">
              <span className="flex-1">{gt`The agent is waiting for approval (${{ kind: request.kind }}).`}</span>
              {(["accept", "decline"] as const).map((decision) => (
                <Button
                  key={decision}
                  size="xs"
                  variant={decision === "accept" ? "default" : "outline"}
                  disabled={busy}
                  onClick={() =>
                    void act({
                      _tag: "threadAction",
                      groupId: thread!.groupId,
                      action: "answer_approval",
                      requestId: request.requestId,
                      decision,
                    })
                  }
                >
                  {decision === "accept" ? gt`Approve` : gt`Decline`}
                </Button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
      <form
        className="grid gap-2 border-t p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {editing !== null ? (
          <div className="flex items-center gap-2 text-muted-foreground text-xs">
            <T>Editing a message</T>
            <Button size="xs" variant="ghost" onClick={() => (setEditing(null), setDraft(""))}>
              <T>Cancel</T>
            </Button>
          </div>
        ) : null}
        {pending.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {pending.map((attachment) => (
              <Badge key={attachment.sha256} variant="outline">
                {attachment.name}
              </Badge>
            ))}
          </div>
        ) : null}
        {canWrite ? (
          <div className="flex items-end gap-2">
            <Textarea
              aria-label={promptMode ? gt`Prompt for the agent` : gt`Message`}
              placeholder={
                confidential
                  ? gt`Confidential message`
                  : promptMode
                    ? gt`Ask the agent…`
                    : gt`Message`
              }
              className="min-h-9 flex-1"
              value={draft}
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            {conversation._tag === "group" && !thread && editing === null ? (
              <>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void attach(file);
                  }}
                />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={gt`Attach a file`}
                  disabled={busy}
                  onClick={() => fileInput.current?.click()}
                >
                  <PaperclipIcon />
                </Button>
              </>
            ) : null}
            {thread && can("send_prompt") ? (
              <Button
                type="button"
                size="sm"
                variant={promptMode ? "default" : "outline"}
                onClick={() => setPromptMode(!promptMode)}
              >
                {promptMode ? gt`Prompt` : gt`Comment`}
              </Button>
            ) : null}
            <Button
              type="submit"
              size="sm"
              disabled={busy || (!draft.trim() && pending.length === 0)}
            >
              {editing !== null ? gt`Save` : gt`Send`}
            </Button>
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">{gt`Your level lets you read this thread only.`}</p>
        )}
        {confidential ? (
          <p className="text-muted-foreground text-xs">
            {gt`Only you and this person can read it. Files can't be attached to confidential messages.`}
          </p>
        ) : null}
        {failure ? (
          <p className="text-destructive text-xs" role="alert">
            {failure}
          </p>
        ) : null}
      </form>
    </>
  );
}

function TimelineRow({
  item,
  overview,
  own,
  editable,
  onEdit,
  onDelete,
  onDownload,
}: {
  readonly item: TeamRelayTimelineItem;
  readonly overview: TeamRelayChatOverview;
  readonly own: boolean;
  readonly editable: boolean;
  readonly onEdit: (id: string, content: string) => void;
  readonly onDelete: (id: string) => void;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
}) {
  const gt = useGT();
  if (item.kind === "activity") return <ActivityRow entry={item.entry} />;
  const message = item.message;
  return (
    <div className="group flex flex-col gap-0.5 px-4 py-1.5">
      <div className="flex items-baseline gap-2 text-xs">
        <span className="font-medium">{displayName(message.author, overview.people)}</span>
        <time
          className="text-muted-foreground"
          dateTime={new Date(message.createdAt * 1000).toISOString()}
        >
          {new Date(message.createdAt * 1000).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit",
          })}
        </time>
        {message.edited ? <span className="text-muted-foreground">{gt`(edited)`}</span> : null}
        {own && editable ? (
          <span className="ml-auto hidden gap-1 group-focus-within:flex group-hover:flex">
            <Button size="xs" variant="ghost" onClick={() => onEdit(message.id, message.content)}>
              <T context="verb, edit a message">Edit</T>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => onDelete(message.id)}>
              <T context="verb, delete a message">Delete</T>
            </Button>
          </span>
        ) : null}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>
      {message.attachments.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {message.attachments.map((attachment) => (
            <Button
              key={attachment.sha256}
              size="xs"
              variant="outline"
              onClick={() => onDownload(attachment)}
            >
              <PaperclipIcon />
              {attachment.name}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ActivityRow({ entry }: { readonly entry: TeamRelayThreadActivityEntry }) {
  const gt = useGT();
  const activity = entry.activity;
  switch (activity._tag) {
    case "message":
      return (
        <div className="flex flex-col gap-0.5 px-4 py-1.5">
          <span className="text-muted-foreground text-xs">
            {activity.role === "assistant"
              ? gt`Agent`
              : activity.role === "user"
                ? gt`Owner`
                : gt`System`}
          </span>
          <p className="whitespace-pre-wrap break-words rounded-md bg-muted/50 px-2 py-1 text-sm">
            {activity.text}
            {activity.truncated ? (
              <span className="text-muted-foreground"> {gt`(shortened)`}</span>
            ) : null}
          </p>
        </div>
      );
    case "run":
      return (
        <p className="px-4 py-0.5 text-muted-foreground text-xs">{gt`Run ${{ status: activity.status }}`}</p>
      );
    case "request":
      return (
        <p className="px-4 py-0.5 text-muted-foreground text-xs">
          {gt`Approval request ${{ status: activity.status }}`}
        </p>
      );
    case "actionResult":
      return activity.outcome === "done" ? null : (
        <p className="px-4 py-0.5 text-muted-foreground text-xs" role="note">
          {activity.outcome === "refused"
            ? gt`The host refused an action: ${{ reason: activity.reason ?? "" }}`
            : gt`The host doesn't support that action: ${{ reason: activity.reason ?? "" }}`}
        </p>
      );
  }
}
