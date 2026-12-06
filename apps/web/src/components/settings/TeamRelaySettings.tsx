import { useAtomValue } from "@effect/atom-react";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  TeamRelayAdminAction,
  TeamRelayOrgRole,
  TeamRelayPerson,
  TeamRelayStatus,
} from "@t3tools/contracts";
import { T, useGT, useMessages, msg, plural, part } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const ROLES: ReadonlyArray<TeamRelayOrgRole> = [
  "super_admin",
  "admin",
  "member",
  "multi_channel_guest",
  "single_channel_guest",
];

const ROLE_LABELS = {
  super_admin: msg("Super Admin"),
  admin: msg("Admin"),
  member: msg("Member"),
  multi_channel_guest: msg("Multi-Channel Guest"),
  single_channel_guest: msg("Single-Channel Guest"),
} as const satisfies Record<TeamRelayOrgRole, string>;

/**
 * Team Relay (Labs) for the selected environment: the relay URL, this server's key and who it
 * belongs to, and for relay Admins the org's people. The relay decides every permission; this
 * page only hides controls the relay would refuse.
 */
export function TeamRelaySettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  const settings = useScopedSettings();
  const environmentId =
    environment?.connection.phase === "connected" ? environment.environmentId : null;
  if (environmentId === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="team-relay" title={gt`Team Relay`}>
          <SettingsRow title={gt`Connect to an environment first`} />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  if (!settings.teamRelayEnabled) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="team-relay" title={gt`Team Relay`}>
          <SettingsRow
            title={gt`Team Relay is off for this environment`}
            description={gt`Turn it on in Settings → Labs.`}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <ConnectionSection key={environmentId} environmentId={environmentId} />
    </SettingsPageContainer>
  );
}

function ConnectionSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const [url, setUrl] = useState(settings.teamRelayUrl);
  const status = useEnvironmentQuery(
    teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const canEdit = useAtomValue(teamRelayEnvironment.rotateKey.permissionAtom(environmentId));
  const rotate = useAtomCommand(teamRelayEnvironment.rotateKey, { label: "rotate Team Relay key" });
  const [failure, setFailure] = useState<string | null>(null);
  const trimmed = url.trim();
  const urlValid = trimmed === "" || /^wss?:\/\/[^\s]+$/.test(trimmed);

  const saveUrl = () => {
    if (!urlValid) return;
    updateSettings({ teamRelayUrl: trimmed });
    status.refresh();
  };
  const rotateKey = async () => {
    setFailure(null);
    const result = await rotate({ environmentId, input: {} });
    if (result._tag !== "Success")
      setFailure(teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`The request failed.`);
  };

  const current = status.data;
  return (
    <>
      <SettingsSection id={searchableSetting("team-relay").id} title={gt`Team Relay`}>
        <SettingsRow
          serverScoped
          settingKeys={["teamRelayUrl"]}
          title={gt`Relay URL`}
          description={gt`The wss:// address of your org's Team Relay.`}
          control={
            <div className="flex items-center gap-2">
              <Input
                aria-label={gt`Relay URL`}
                className="w-72"
                placeholder="wss://relay.example.com"
                value={url}
                onChange={(event) => setUrl(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") saveUrl();
                }}
              />
              <Button
                size="xs"
                variant="outline"
                disabled={!urlValid || trimmed === settings.teamRelayUrl}
                onClick={saveUrl}
              >
                <T>Save</T>
              </Button>
            </div>
          }
        >
          {urlValid ? null : (
            <p className="px-4 pb-3 text-destructive text-xs">{gt`Use a wss:// or ws:// address.`}</p>
          )}
        </SettingsRow>
        {current === null && status.isPending ? (
          <div className="grid gap-3 px-4 py-3">
            <Skeleton className="h-4 w-40" />
          </div>
        ) : current === null ? (
          <SettingsRow
            title={gt`Could not read the Team Relay status`}
            description={status.error}
            control={
              <Button size="xs" variant="outline" onClick={status.refresh}>
                <T>Retry</T>
              </Button>
            }
          />
        ) : (
          <StatusRows status={current} canEdit={canEdit} onRotate={rotateKey} failure={failure} />
        )}
      </SettingsSection>
      {current?.state === "connected" &&
      current.identity &&
      isRelayAdmin(current.identity.orgRole) ? (
        <PeopleSection
          environmentId={environmentId}
          myRole={current.identity.orgRole}
          myPersonId={current.identity.personId}
        />
      ) : null}
    </>
  );
}

const isRelayAdmin = (role: TeamRelayOrgRole) => role === "super_admin" || role === "admin";

function StatusRows({
  status,
  canEdit,
  onRotate,
  failure,
}: {
  readonly status: TeamRelayStatus;
  readonly canEdit: boolean;
  readonly onRotate: () => void;
  readonly failure: string | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (status.state === "not-configured") {
    return (
      <SettingsRow
        title={gt`Not connected`}
        description={gt`Enter the relay URL to create this server's key.`}
      />
    );
  }
  const badge =
    status.state === "connected" ? (
      <Badge variant="success">
        <T>Connected</T>
      </Badge>
    ) : status.state === "unbound" ? (
      <Badge variant="warning">
        <T>Waiting for an admin</T>
      </Badge>
    ) : (
      <Badge variant="destructive">
        <T>Unreachable</T>
      </Badge>
    );
  const description =
    status.state === "connected" && status.identity
      ? gt`Signed in as ${{ name: status.identity.displayName }} (${{ email: status.identity.email }}) · ${{ role: messages(ROLE_LABELS[status.identity.orgRole]) }}`
      : status.state === "unbound"
        ? gt`The relay doesn't know this key yet. Ask a relay Admin to add it to your account.`
        : (status.detail ?? gt`The relay couldn't be reached.`);
  return (
    <>
      <SettingsRow title={gt`Status`} status={badge} description={description} />
      {status.pubkey ? (
        <SettingsRow
          title={gt`This server's key`}
          description={<code className="break-all text-xs">{status.pubkey}</code>}
          control={
            <div className="flex items-center gap-2">
              <CopyKeyButton pubkey={status.pubkey} />
              <Button size="xs" variant="outline" disabled={!canEdit} onClick={onRotate}>
                <T>Replace key</T>
              </Button>
            </div>
          }
        >
          {failure ? <p className="px-4 pb-3 text-destructive text-xs">{failure}</p> : null}
        </SettingsRow>
      ) : null}
    </>
  );
}

function CopyKeyButton({ pubkey }: { readonly pubkey: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "Team Relay key",
      unavailableMessage: msg("Clipboard API is unavailable while copying the key."),
      failureMessage: msg("Failed to copy the key to the clipboard."),
    },
  });
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`Copy key`}
      onClick={() => copyToClipboard(pubkey, undefined)}
    >
      {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </Button>
  );
}

/** Roles this caller may give, per the relay's rules; the relay checks again. */
const assignableRoles = (myRole: TeamRelayOrgRole) =>
  myRole === "super_admin" ? ROLES : ROLES.filter((role) => !isRelayAdmin(role));

function PeopleSection({
  environmentId,
  myRole,
  myPersonId,
}: {
  readonly environmentId: EnvironmentId;
  readonly myRole: TeamRelayOrgRole;
  readonly myPersonId: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const people = useEnvironmentQuery(
    teamRelayEnvironment.people({ environmentId, input: {} }),
    messages,
  );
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

  return (
    <SettingsSection id="team-relay-people" title={gt`People`}>
      <AddPersonRow myRole={myRole} disabled={!canEdit || busy} onAdd={act} />
      {failure ? (
        <p className="px-4 py-2 text-destructive text-xs" role="alert">
          {failure}
        </p>
      ) : null}
      {people.data === null && people.isPending ? (
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-8 w-full" />
        </div>
      ) : people.data === null ? (
        <SettingsRow title={gt`Could not load people`} description={people.error} />
      ) : (
        people.data.map((person) => (
          <PersonRow
            key={person.id}
            person={person}
            myRole={myRole}
            isMe={person.id === myPersonId}
            disabled={!canEdit || busy}
            onAct={act}
          />
        ))
      )}
    </SettingsSection>
  );
}

function PersonRow({
  person,
  myRole,
  isMe,
  disabled,
  onAct,
}: {
  readonly person: TeamRelayPerson;
  readonly myRole: TeamRelayOrgRole;
  readonly isMe: boolean;
  readonly disabled: boolean;
  readonly onAct: (action: TeamRelayAdminAction) => Promise<boolean>;
}) {
  const gt = useGT();
  const messages = useMessages();
  // Admins manage Members and guests only; Super Admins manage everyone.
  const manageable = myRole === "super_admin" || !isRelayAdmin(person.orgRole);
  const activeKeys = person.keys.filter((key) => key.revokedAt === null).length;
  const roles = assignableRoles(myRole);
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {person.displayName}
          {person.status === "deactivated" ? (
            <Badge variant="outline">
              <T>Deactivated</T>
            </Badge>
          ) : null}
        </span>
      }
      description={gt`${{ email: person.email }} · ${plural({ count: activeKeys }, { one: part`${{ count: activeKeys }} active key`, other: part`${{ count: activeKeys }} active keys` })}`}
      control={
        <div className="flex items-center gap-2">
          <Select
            value={person.orgRole}
            disabled={disabled || !manageable || isMe}
            onValueChange={(value) => {
              if (value && value !== person.orgRole)
                void onAct({
                  _tag: "setRole",
                  personId: person.id,
                  orgRole: value as TeamRelayOrgRole,
                });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Role for ${{ name: person.displayName }}`}>
              <SelectValue>{messages(ROLE_LABELS[person.orgRole])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(roles.includes(person.orgRole) ? roles : [person.orgRole, ...roles]).map((role) => (
                <SelectItem key={role} value={role}>
                  {messages(ROLE_LABELS[role])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {person.status === "active" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled || !manageable || isMe}
              onClick={() => void onAct({ _tag: "deactivate", personId: person.id })}
            >
              <T>Deactivate</T>
            </Button>
          ) : (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled || !manageable}
              onClick={() => void onAct({ _tag: "reactivate", personId: person.id })}
            >
              <T>Reactivate</T>
            </Button>
          )}
        </div>
      }
    />
  );
}

function AddPersonRow({
  myRole,
  disabled,
  onAdd,
}: {
  readonly myRole: TeamRelayOrgRole;
  readonly disabled: boolean;
  readonly onAdd: (action: TeamRelayAdminAction) => Promise<boolean>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<TeamRelayOrgRole>("member");
  const ready = /^[^\s@]+@[^\s@]+$/.test(email.trim()) && name.trim() !== "";
  const submit = async () => {
    if (!ready) return;
    if (
      await onAdd({
        _tag: "addPerson",
        email: email.trim(),
        displayName: name.trim(),
        orgRole: role,
      })
    ) {
      setEmail("");
      setName("");
    }
  };
  return (
    <SettingsRow
      title={gt`Add a person`}
      description={gt`They sign in with Google, or an Admin adds their key.`}
      control={
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label={gt`Email`}
            placeholder={gt`Email`}
            className="w-48"
            value={email}
            onChange={(e) => setEmail(e.currentTarget.value)}
          />
          <Input
            aria-label={gt`Name`}
            placeholder={gt`Name`}
            className="w-36"
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
          />
          <Select
            value={role}
            onValueChange={(value) => value && setRole(value as TeamRelayOrgRole)}
          >
            <SelectTrigger size="sm" aria-label={gt`Role`}>
              <SelectValue>{messages(ROLE_LABELS[role])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {assignableRoles(myRole).map((option) => (
                <SelectItem key={option} value={option}>
                  {messages(ROLE_LABELS[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button size="xs" disabled={disabled || !ready} onClick={() => void submit()}>
            <T>Add</T>
          </Button>
        </div>
      }
    />
  );
}
