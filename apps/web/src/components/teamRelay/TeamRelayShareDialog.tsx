import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  teamRelayShareLevelRank,
  type ScopedThreadRef,
  type TeamRelayShareSubjectType,
  type TeamRelayThreadShareAction,
  type TeamRelayThreadShareLevel,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { ROLE_LABELS, ROLES, SHARE_LEVEL_LABELS } from "../settings/teamRelayCommon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { teamRelayShareDialogThreadAtom } from "./teamRelayShareDialogState";

/** Suggestions aren't supported by this host yet, so the level isn't offered. */
const OFFERED_LEVELS: ReadonlyArray<TeamRelayThreadShareLevel> = [
  "view",
  "comment",
  "prompt",
  "full",
];

export function TeamRelayShareDialogHost() {
  const threadRef = useAtomValue(teamRelayShareDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <TeamRelayShareDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={() => appAtomRegistry.set(teamRelayShareDialogThreadAtom, null)}
    />
  );
}

function TeamRelayShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const environmentId = threadRef.environmentId;
  const sharing = useEnvironmentQuery(
    teamRelayEnvironment.threadSharing({ environmentId, input: { threadId: threadRef.threadId } }),
    messages,
  );
  const canEdit = useAtomValue(
    teamRelayEnvironment.threadShareAction.permissionAtom(environmentId),
  );
  const shareAction = useAtomCommand(teamRelayEnvironment.threadShareAction, {
    label: "Team Relay share",
    reportFailure: false,
  });
  const [subjectType, setSubjectType] = useState<TeamRelayShareSubjectType>("person");
  const [subjectId, setSubjectId] = useState("");
  const [level, setLevel] = useState<TeamRelayThreadShareLevel>("view");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const act = async (input: TeamRelayThreadShareAction) => {
    setBusy(true);
    setFailure(null);
    const result = await shareAction({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") return true;
    setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    return false;
  };
  const add = async () => {
    const id = subjectId.trim();
    if (!id) return;
    const shared = await act({
      _tag: "share",
      threadId: threadRef.threadId,
      subjectType,
      subjectId: id,
      level,
    });
    if (shared) setSubjectId("");
  };

  const data = sharing.data;
  const candidates =
    subjectType === "person"
      ? (data?.candidates.people ?? []).map((person) => ({
          id: person.id,
          name: person.displayName,
        }))
      : subjectType === "group"
        ? (data?.candidates.groups ?? [])
        : [];
  const subjectName = (type: TeamRelayShareSubjectType, id: string) =>
    (type === "person"
      ? data?.people.find((person) => person.personId === id)?.displayName
      : type === "group"
        ? data?.candidates.groups.find((group) => group.id === id)?.name
        : undefined) ?? id;
  const typeLabels = {
    person: gt({ context: "share a thread with one person" })`Person`,
    group: gt({ context: "share a thread with a people group" })`Group`,
    channel: gt({ context: "share a thread with a chat channel" })`Channel`,
  } as const;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Share on Team Relay</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              People you share with see this thread in Team Relay and act only within their level.
              This server checks the level on every action. Shared threads are stored on the relay,
              so your org&apos;s retention and legal holds cover them.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            {sharing.isPending && data === null ? (
              <p className="text-muted-foreground text-sm">{gt`Loading…`}</p>
            ) : null}
            {data && data.shares.length > 0 ? (
              <ul className="grid gap-2" aria-label={gt`Current shares`}>
                {data.shares.map((share) => (
                  <li
                    key={`${share.subjectType}:${share.subjectId}`}
                    className="flex items-center gap-2"
                  >
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {subjectName(share.subjectType, share.subjectId)}
                      <span className="ml-2 text-muted-foreground text-xs">
                        {typeLabels[share.subjectType]}
                      </span>
                    </span>
                    <Select
                      value={share.level}
                      disabled={!canEdit || busy}
                      onValueChange={(value) => {
                        if (value && value !== share.level)
                          void act({
                            _tag: "share",
                            threadId: threadRef.threadId,
                            subjectType: share.subjectType,
                            subjectId: share.subjectId,
                            level: value as TeamRelayThreadShareLevel,
                          });
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        aria-label={gt`Level for ${{ name: subjectName(share.subjectType, share.subjectId) }}`}
                      >
                        <SelectValue>{messages(SHARE_LEVEL_LABELS[share.level])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {OFFERED_LEVELS.map((option) => (
                          <SelectItem key={option} value={option}>
                            {messages(SHARE_LEVEL_LABELS[option])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canEdit || busy}
                      onClick={() =>
                        void act({
                          _tag: "unshare",
                          threadId: threadRef.threadId,
                          subjectType: share.subjectType,
                          subjectId: share.subjectId,
                        })
                      }
                    >
                      <T context="stop sharing a thread with someone">Revoke</T>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : data ? (
              <p className="text-muted-foreground text-sm">{gt`Not shared with anyone yet.`}</p>
            ) : null}

            <div className="grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={subjectType}
                  onValueChange={(value) => {
                    if (!value) return;
                    setSubjectType(value as TeamRelayShareSubjectType);
                    setSubjectId("");
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Share with`}>
                    <SelectValue>{typeLabels[subjectType]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(["person", "group", "channel"] as const).map((type) => (
                      <SelectItem key={type} value={type}>
                        {typeLabels[type]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                {candidates.length > 0 ? (
                  <Select
                    value={subjectId}
                    onValueChange={(value) => setSubjectId((value as string) ?? "")}
                  >
                    <SelectTrigger size="sm" className="min-w-44" aria-label={gt`Who`}>
                      <SelectValue>
                        {candidates.find((candidate) => candidate.id === subjectId)?.name ??
                          gt`Choose…`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {candidates.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <Input
                    className="w-56"
                    aria-label={gt`ID`}
                    placeholder={
                      subjectType === "channel" ? gt`Channel ID` : gt`Person or group ID`
                    }
                    value={subjectId}
                    onChange={(event) => setSubjectId(event.currentTarget.value)}
                  />
                )}
                <Select
                  value={level}
                  onValueChange={(value) => value && setLevel(value as TeamRelayThreadShareLevel)}
                >
                  <SelectTrigger size="sm" aria-label={gt`Level`}>
                    <SelectValue>{messages(SHARE_LEVEL_LABELS[level])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {OFFERED_LEVELS.map((option) => (
                      <SelectItem key={option} value={option}>
                        {messages(SHARE_LEVEL_LABELS[option])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  size="sm"
                  disabled={!canEdit || busy || subjectId.trim() === ""}
                  onClick={() => void add()}
                >
                  <T context="verb, share the thread">Share</T>
                </Button>
              </div>
              {level === "full" ? (
                <p className="text-warning text-xs" role="note">
                  {gt`Full access lets them answer approvals and change the thread as if they were you.`}
                </p>
              ) : null}
              {data && candidates.length === 0 && subjectType !== "channel" ? (
                <p className="text-muted-foreground text-xs">
                  {gt`The relay lists people and groups for Admins only. Ask an Admin for the ID.`}
                </p>
              ) : null}
              {data?.caps ? (
                <p className="text-muted-foreground text-xs">
                  {gt`Your org caps each role's level:`}{" "}
                  {ROLES.map(
                    (role) =>
                      `${messages(ROLE_LABELS[role])} ${messages(SHARE_LEVEL_LABELS[data.caps![role]])}`,
                  ).join(" · ")}
                </p>
              ) : null}
            </div>
            {data && data.people.length > 0 ? (
              <div className="grid gap-1">
                <p className="font-medium text-xs">{gt`Who can open it`}</p>
                <ul className="grid gap-0.5 text-muted-foreground text-xs">
                  {data.people
                    .toSorted(
                      (a, b) => teamRelayShareLevelRank(b.level) - teamRelayShareLevelRank(a.level),
                    )
                    .map((person) => (
                      <li key={person.personId}>
                        {person.displayName ?? person.personId} ·{" "}
                        {messages(SHARE_LEVEL_LABELS[person.level])}
                      </li>
                    ))}
                </ul>
              </div>
            ) : null}
            {failure ? (
              <p role="alert" className="text-destructive text-xs">
                {failure}
              </p>
            ) : null}
            {sharing.error && data === null ? (
              <p role="alert" className="text-destructive text-xs">
                {teamRelayFailure(sharing.failure) ?? sharing.error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" onClick={onClose} disabled={busy}>
            <T context="button that closes the dialog">Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
