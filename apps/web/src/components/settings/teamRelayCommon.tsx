import { useAtomValue } from "@effect/atom-react";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  TeamRelayAdminAction,
  TeamRelayOrgRole,
  TeamRelayThreadShareLevel,
} from "@t3tools/contracts";
import { useGT, msg } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { teamRelayEnvironment } from "../../state/teamRelay";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { personName, type NamedPerson } from "./teamRelay.logic";

export const ROLES: ReadonlyArray<TeamRelayOrgRole> = [
  "super_admin",
  "admin",
  "member",
  "multi_channel_guest",
  "single_channel_guest",
];

export const ROLE_LABELS = {
  super_admin: msg("Super Admin"),
  admin: msg("Admin"),
  member: msg("Member"),
  multi_channel_guest: msg("Multi-Channel Guest"),
  single_channel_guest: msg("Single-Channel Guest"),
} as const satisfies Record<TeamRelayOrgRole, string>;

export const SHARE_LEVELS: ReadonlyArray<TeamRelayThreadShareLevel> = [
  "view",
  "comment",
  "suggest",
  "prompt",
  "full",
];

export const SHARE_LEVEL_LABELS = {
  view: msg({ context: "thread sharing level" })`View`,
  comment: msg({ context: "thread sharing level" })`Comment`,
  suggest: msg({ context: "thread sharing level" })`Suggest`,
  prompt: msg({ context: "thread sharing level" })`Prompt`,
  full: msg({ context: "thread sharing level" })`Full`,
} as const satisfies Record<TeamRelayThreadShareLevel, unknown>;

/**
 * One relay admin action at a time for a section, with the relay's reason when it refuses.
 * Resolves true when the relay accepted it.
 */
export function useTeamRelayAdmin(environmentId: EnvironmentId) {
  const gt = useGT();
  const canEdit = useAtomValue(teamRelayEnvironment.admin.permissionAtom(environmentId));
  const admin = useAtomCommand(teamRelayEnvironment.admin, { label: "Team Relay admin action" });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (action: TeamRelayAdminAction) => {
    setBusy(true);
    setFailure(null);
    const result = await admin({ environmentId, input: action });
    setBusy(false);
    if (result._tag === "Success") return true;
    setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
    return false;
  };
  return { act, failure, busy, disabled: !canEdit || busy };
}

export function FailureNote({ failure }: { readonly failure: string | null }) {
  if (!failure) return null;
  return (
    <p className="px-4 py-2 text-destructive text-xs" role="alert">
      {failure}
    </p>
  );
}

/** Picks one person to add somewhere; resets after each pick. */
export function PersonPicker({
  people,
  label,
  disabled,
  onPick,
}: {
  readonly people: ReadonlyArray<NamedPerson>;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPick: (personId: string) => void;
}) {
  return (
    <Select
      value=""
      disabled={disabled === true || people.length === 0}
      onValueChange={(value) => {
        if (value) onPick(value as string);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {people.map((person) => (
          <SelectItem key={person.id} value={person.id}>
            {person.displayName}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/**
 * Chosen people as removable badges. Ids the caller can't see as people (an officer who isn't
 * an Admin can't list them) show as ids.
 */
export function PeopleChips({
  ids,
  people,
  disabled,
  onRemove,
}: {
  readonly ids: ReadonlyArray<string>;
  readonly people: ReadonlyArray<NamedPerson> | null;
  readonly disabled?: boolean;
  readonly onRemove: (personId: string) => void;
}) {
  const gt = useGT();
  if (ids.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {ids.map((id) => {
        const name = personName(people, id);
        return (
          <Badge key={id} variant="outline">
            <span className="flex items-center gap-1">
              {name}
              <button
                type="button"
                className="rounded-sm opacity-70 hover:opacity-100 disabled:opacity-40"
                aria-label={gt`Remove ${{ name }}`}
                disabled={disabled}
                onClick={() => onRemove(id)}
              >
                <XIcon className="size-3" />
              </button>
            </span>
          </Badge>
        );
      })}
    </div>
  );
}
