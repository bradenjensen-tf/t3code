import { useAtomValue } from "@effect/atom-react";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  TeamRelayChannelKind,
  TeamRelayComplianceAction,
  TeamRelayComplianceResult,
  TeamRelayExport,
  TeamRelayFoundEvent,
  TeamRelayHold,
  TeamRelayOrgRole,
  TeamRelayComplianceDirectory,
  TeamRelayPerson,
  TeamRelayRetentionPolicy,
  TeamRelayRetentionScope,
  TeamRelayStatus,
} from "@t3tools/contracts";
import { T, useGT, useMessages, msg, plural, part } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment } from "../../state/teamRelay";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  EMPTY_FILTER_FORM,
  EMPTY_HOLD_FORM,
  downloadBase64File,
  holdSpec,
  personName,
  searchFilters,
  type FilterForm,
  type NamedPerson,
} from "./teamRelay.logic";
import { FailureNote, PeopleChips, PersonPicker, useTeamRelayAdmin } from "./teamRelayCommon";
import { GoogleSignInButton, googleSignInSupported } from "./TeamRelayGoogleSignIn";

/**
 * Compliance for Compliance Officers: a step-up session opened with a fresh Google sign-in,
 * then legal holds, search and export. The relay audits every call made here.
 */
export function TeamRelayComplianceSections({
  environmentId,
  status,
  googleClientId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus;
  readonly googleClientId: string;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  return (
    <>
      <SessionSection
        environmentId={environmentId}
        status={status}
        googleClientId={googleClientId}
      />
      {status.complianceSession ? (
        <>
          <HoldsSection environmentId={environmentId} people={people} />
          <SearchSection environmentId={environmentId} people={people} />
        </>
      ) : null}
    </>
  );
}

function SessionSection({
  environmentId,
  status,
  googleClientId,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: TeamRelayStatus;
  readonly googleClientId: string;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const admin = useTeamRelayAdmin(environmentId);
  const session = status.complianceSession;
  const stepUp = status.googleNonces?.stepUp;
  const startSession = (idToken: string) =>
    void admin.act({ _tag: "startComplianceSession", idToken });
  return (
    <SettingsSection id="team-relay-compliance" title={gt`Compliance`}>
      {session ? (
        <SettingsRow
          title={gt`Compliance session`}
          status={
            <Badge variant="success">{gt({ context: "compliance session state" })`Open`}</Badge>
          }
          description={gt`Open until ${{ time: formatDateTimeTimestamp(session.expiresAt, timestampFormat) }}.`}
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={admin.disabled}
              onClick={() => void admin.act({ _tag: "endComplianceSession" })}
            >
              <T>End session</T>
            </Button>
          }
        />
      ) : (
        <SettingsRow
          title={gt`Start a compliance session`}
          description={
            googleClientId === ""
              ? gt`Compliance sessions need Google sign-in. Set the Google client ID above.`
              : googleSignInSupported()
                ? gt`Sign in with Google again to confirm it's you. A session lasts an hour.`
                : gt`Google sign-in works in a browser. Open this server in T3 Code on the web to start a session; it then applies here too.`
          }
          control={
            googleClientId !== "" && googleSignInSupported() && stepUp && !admin.busy ? (
              <GoogleSignInButton clientId={googleClientId} nonce={stepUp} onToken={startSession} />
            ) : null
          }
        />
      )}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}

/** Runs one audited compliance call and keeps the relay's refusal, with its HTTP status. */
function useComplianceCall(environmentId: EnvironmentId) {
  const gt = useGT();
  const canRun = useAtomValue(teamRelayEnvironment.compliance.permissionAtom(environmentId));
  const run = useAtomCommand(teamRelayEnvironment.compliance, {
    label: "Team Relay compliance call",
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ detail: string; status?: number } | null>(null);
  const call = async (
    action: TeamRelayComplianceAction,
  ): Promise<TeamRelayComplianceResult | null> => {
    setBusy(true);
    setFailure(null);
    const result = await run({ environmentId, input: action });
    setBusy(false);
    if (result._tag === "Success") return result.value;
    const error = squashAtomCommandFailure(result);
    const status =
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof error.status === "number"
        ? error.status
        : undefined;
    setFailure({
      detail: teamRelayFailure(error) ?? gt`The request failed.`,
      ...(status === undefined ? {} : { status }),
    });
    return null;
  };
  return { call, busy, failure, disabled: !canRun || busy };
}

function HoldsSection({
  environmentId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const holds = useEnvironmentQuery(
    teamRelayEnvironment.holds({ environmentId, input: {} }),
    messages,
  );
  const admin = useTeamRelayAdmin(environmentId);
  const directory = useComplianceDirectory(environmentId);
  const [form, setForm] = useState(EMPTY_HOLD_FORM);
  const spec = holdSpec(form);
  const create = async () => {
    if (spec && (await admin.act({ _tag: "createHold", hold: spec }))) setForm(EMPTY_HOLD_FORM);
  };
  return (
    <SettingsSection id="team-relay-holds" title={gt`Legal holds`}>
      <SettingsRow
        title={gt`Place a hold`}
        description={gt`Held messages can't be deleted, even by retention. Custodians bring in everything they wrote and every channel they were in; with no custodians or channels, a hold covers everything in its dates.`}
      >
        <div className="grid gap-2 px-4 pb-3 sm:grid-cols-2">
          <Input
            aria-label={gt`Case ID`}
            placeholder={gt`Case ID`}
            value={form.caseId}
            onChange={(e) => setForm({ ...form, caseId: e.currentTarget.value })}
          />
          <Input
            aria-label={gt`Hold name`}
            placeholder={gt`Name (optional)`}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.currentTarget.value })}
          />
          <CustodiansField
            ids={form.custodians}
            people={directory.data?.people ?? people}
            onChange={(custodians) => setForm({ ...form, custodians })}
          />
          <ChannelsField
            ids={form.channels}
            channels={directory.data?.channels ?? null}
            onChange={(channels) => setForm({ ...form, channels })}
          />
          <Input
            aria-label={gt`Text query`}
            placeholder={gt`Text query (optional)`}
            value={form.query}
            onChange={(e) => setForm({ ...form, query: e.currentTarget.value })}
          />
          <DateRange
            from={form.from}
            to={form.to}
            onChange={(from, to) => setForm({ ...form, from, to })}
          />
        </div>
        <div className="flex justify-end px-4 pb-3">
          <Button size="xs" disabled={admin.disabled || !spec} onClick={() => void create()}>
            <T>Place hold</T>
          </Button>
        </div>
      </SettingsRow>
      <FailureNote failure={admin.failure} />
      {holds.data === null && holds.isPending ? (
        <div className="grid gap-3 px-4 py-3">
          <Skeleton className="h-8 w-full" />
        </div>
      ) : holds.data === null ? (
        <SettingsRow title={gt`Could not load holds`} description={holds.error} />
      ) : holds.data.length === 0 ? (
        <SettingsRow title={gt`No holds yet`} />
      ) : (
        holds.data.map((hold) => (
          <HoldRow
            key={hold.id}
            environmentId={environmentId}
            hold={hold}
            people={people}
            disabled={admin.disabled}
            onRelease={() => void admin.act({ _tag: "releaseHold", holdId: hold.id })}
          />
        ))
      )}
    </SettingsSection>
  );
}

function holdScope(
  hold: TeamRelayHold,
  people: ReadonlyArray<TeamRelayPerson> | null,
  everything: string,
) {
  const parts = [
    ...hold.custodians.map((id) => personName(people, id)),
    ...hold.channels.map((id) => `#${id}`),
  ];
  return parts.length === 0 ? everything : parts.join(", ");
}

function HoldRow({
  environmentId,
  hold,
  people,
  disabled,
  onRelease,
}: {
  readonly environmentId: EnvironmentId;
  readonly hold: TeamRelayHold;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
  readonly disabled: boolean;
  readonly onRelease: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const compliance = useComplianceCall(environmentId);
  const [versions, setVersions] = useState<ReadonlyArray<TeamRelayHold> | null>(null);
  const toggleHistory = async () => {
    if (versions) return setVersions(null);
    const result = await compliance.call({ _tag: "holdHistory", holdId: hold.id });
    if (result?._tag === "holdHistory") setVersions(result.versions);
  };
  const everything = gt`Everything in its dates`;
  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          {hold.name ? gt`${{ caseId: hold.caseId }} · ${{ name: hold.name }}` : hold.caseId}
          {hold.status === "active" ? (
            <Badge variant="warning">
              <T context="legal hold state">Active</T>
            </Badge>
          ) : (
            <Badge variant="outline">
              <T context="legal hold state">Released</T>
            </Badge>
          )}
        </span>
      }
      description={gt`Version ${{ version: hold.version }} · ${{ scope: holdScope(hold, people, everything) }}`}
      control={
        <div className="flex items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            disabled={compliance.disabled}
            onClick={() => void toggleHistory()}
          >
            {versions ? (
              <T>Hide history</T>
            ) : (
              <T context="version history of a legal hold">History</T>
            )}
          </Button>
          {hold.status === "active" ? (
            <Button size="xs" variant="outline" disabled={disabled} onClick={onRelease}>
              <T context="verb, ends a legal hold">Release</T>
            </Button>
          ) : null}
        </div>
      }
    >
      {compliance.failure ? <FailureNote failure={compliance.failure.detail} /> : null}
      {versions ? (
        <ol className="grid gap-1 px-4 pb-3 text-muted-foreground text-xs">
          {versions.map((version) => (
            <li key={version.version}>
              {gt`Version ${{ version: version.version }} · ${{ status: version.status === "active" ? gt`active` : gt`released` }} · ${{ time: formatDateTimeTimestamp(version.createdAt, timestampFormat) }} · ${{ name: personName(people, version.createdBy) }} · ${{ scope: holdScope(version, people, everything) }}`}
            </li>
          ))}
        </ol>
      ) : null}
    </SettingsRow>
  );
}

/**
 * The relay's people and channels for officers. Holds and search share one read, made when the
 * forms open; the relay audits each read, so it isn't refetched per render.
 */
function useComplianceDirectory(environmentId: EnvironmentId) {
  return useEnvironmentQuery(
    teamRelayEnvironment.complianceDirectory({ environmentId, input: {} }),
  );
}

/** Channels picked from the directory, or typed ids while it's unavailable. */
function ChannelsField({
  ids,
  channels,
  onChange,
}: {
  readonly ids: ReadonlyArray<string>;
  readonly channels: TeamRelayComplianceDirectory["channels"] | null;
  readonly onChange: (ids: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [typed, setTyped] = useState("");
  const add = (id: string) => onChange(ids.includes(id) ? ids : [...ids, id]);
  const nameOf = (id: string) => {
    const channel = channels?.find((candidate) => candidate.id === id);
    return channel ? `#${channel.name}${channel.archivedAt ? ` ${gt`(archived)`}` : ""}` : id;
  };
  return (
    <div className="grid gap-1.5">
      {channels ? (
        <PersonPicker
          label={gt`Add channel`}
          people={channels
            .filter((channel) => !ids.includes(channel.id))
            .map((channel) => ({ id: channel.id, displayName: nameOf(channel.id) }))}
          onPick={add}
        />
      ) : (
        <Input
          aria-label={gt`Channel ID`}
          placeholder={gt`Channel ID, then Enter`}
          value={typed}
          onChange={(e) => setTyped(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && typed.trim() !== "") {
              add(typed.trim());
              setTyped("");
            }
          }}
        />
      )}
      <PeopleChips
        ids={ids}
        people={ids.map((id) => ({ id, displayName: nameOf(id) }))}
        onRemove={(id) => onChange(ids.filter((existing) => existing !== id))}
      />
    </div>
  );
}

/** Custodians: picked from people when the caller can list them, else typed or pasted ids. */
function CustodiansField({
  ids,
  people,
  onChange,
}: {
  readonly ids: ReadonlyArray<string>;
  readonly people: ReadonlyArray<NamedPerson> | null;
  readonly onChange: (ids: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const [typed, setTyped] = useState("");
  const add = (id: string) => onChange(ids.includes(id) ? ids : [...ids, id]);
  return (
    <div className="grid gap-1.5">
      {people ? (
        <PersonPicker
          label={gt`Add custodian`}
          people={people.filter((person) => !ids.includes(person.id))}
          onPick={add}
        />
      ) : (
        <Input
          aria-label={gt`Custodian person ID`}
          placeholder={gt`Custodian person ID, then Enter`}
          value={typed}
          onChange={(e) => setTyped(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && typed.trim() !== "") {
              add(typed.trim());
              setTyped("");
            }
          }}
        />
      )}
      <PeopleChips
        ids={ids}
        people={people}
        onRemove={(id) => onChange(ids.filter((existing) => existing !== id))}
      />
    </div>
  );
}

function DateRange({
  from,
  to,
  onChange,
}: {
  readonly from: string;
  readonly to: string;
  readonly onChange: (from: string, to: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-2">
      <Input
        type="date"
        aria-label={gt`From (UTC)`}
        value={from}
        onChange={(e) => onChange(e.currentTarget.value, to)}
      />
      <Input
        type="date"
        aria-label={gt`To (UTC)`}
        value={to}
        onChange={(e) => onChange(from, e.currentTarget.value)}
      />
    </div>
  );
}

function SearchSection({
  environmentId,
  people,
}: {
  readonly environmentId: EnvironmentId;
  readonly people: ReadonlyArray<TeamRelayPerson> | null;
}) {
  const gt = useGT();
  const compliance = useComplianceCall(environmentId);
  const directory = useComplianceDirectory(environmentId);
  const [form, setForm] = useState<FilterForm>(EMPTY_FILTER_FORM);
  const [caseId, setCaseId] = useState("");
  const [events, setEvents] = useState<ReadonlyArray<TeamRelayFoundEvent> | null>(null);
  const [bundle, setBundle] = useState<TeamRelayExport | null>(null);
  const [lastCall, setLastCall] = useState<"search" | "export">("search");
  const filters = searchFilters(form);
  const search = async () => {
    if (!filters) return;
    setLastCall("search");
    const result = await compliance.call({ _tag: "search", filters });
    if (result?._tag === "search") setEvents(result.events);
  };
  const exportCase = async () => {
    if (!filters || caseId.trim() === "") return;
    setBundle(null);
    setLastCall("export");
    const result = await compliance.call({ _tag: "export", caseId: caseId.trim(), filters });
    if (result?._tag === "export") setBundle(result.export);
  };
  return (
    <SettingsSection id="team-relay-search" title={gt`Search and export`}>
      <SettingsRow
        title={gt`Filters`}
        description={gt`Results include deleted and edited versions. Each search and export is recorded in the relay's audit log.`}
      >
        <div className="grid gap-2 px-4 pb-3 sm:grid-cols-2">
          <CustodiansField
            ids={form.custodians}
            people={directory.data?.people ?? people}
            onChange={(custodians) => setForm({ ...form, custodians })}
          />
          <ChannelsField
            ids={form.channels}
            channels={directory.data?.channels ?? null}
            onChange={(channels) => setForm({ ...form, channels })}
          />
          <Input
            aria-label={gt`Event kinds`}
            placeholder={gt`Event kinds, e.g. 9 1`}
            value={form.kinds}
            onChange={(e) => setForm({ ...form, kinds: e.currentTarget.value })}
          />
          <Input
            aria-label={gt`Text`}
            placeholder={gt`Text (optional)`}
            value={form.text}
            onChange={(e) => setForm({ ...form, text: e.currentTarget.value })}
          />
          <DateRange
            from={form.from}
            to={form.to}
            onChange={(from, to) => setForm({ ...form, from, to })}
          />
        </div>
        {filters === null ? (
          <p className="px-4 pb-3 text-destructive text-xs">
            <T>Event kinds are whole numbers from 0 to 65535.</T>
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-2 px-4 pb-3">
          <Button
            size="xs"
            disabled={compliance.disabled || !filters}
            onClick={() => void search()}
          >
            <T context="verb, runs a search">Search</T>
          </Button>
          <Input
            aria-label={gt`Export case ID`}
            placeholder={gt`Case ID for export`}
            className="w-40"
            value={caseId}
            onChange={(e) => setCaseId(e.currentTarget.value)}
          />
          <Button
            size="xs"
            variant="outline"
            disabled={compliance.disabled || !filters || caseId.trim() === ""}
            onClick={() => void exportCase()}
          >
            <T context="verb, exports a case">Export</T>
          </Button>
        </div>
      </SettingsRow>
      {compliance.failure?.status === 403 && lastCall === "export" ? (
        <SettingsRow
          title={gt`Export refused`}
          description={gt`The relay refused this export: ${{ detail: compliance.failure.detail }}. Large cases and relays with exports off go through the relay's own export command.`}
        />
      ) : compliance.failure ? (
        <FailureNote failure={compliance.failure.detail} />
      ) : null}
      {bundle ? <ExportResult bundle={bundle} caseId={caseId.trim()} /> : null}
      {events ? <SearchResults events={events} /> : null}
    </SettingsSection>
  );
}

function ExportResult({
  bundle,
  caseId,
}: {
  readonly bundle: TeamRelayExport;
  readonly caseId: string;
}) {
  const gt = useGT();
  const files = Object.entries(bundle.files);
  return (
    <SettingsRow
      title={gt`Export ready`}
      description={
        <span className="grid gap-1">
          <span>
            {gt`${plural({ count: bundle.events }, { one: part`${{ count: bundle.events }} event`, other: part`${{ count: bundle.events }} events` })}. Check the bundle offline against the manifest hash:`}
          </span>
          <code className="break-all text-xs">{bundle.manifestSha256}</code>
        </span>
      }
    >
      <ul className="grid gap-1 px-4 pb-3">
        {files.map(([path, base64]) => (
          <li key={path} className="flex items-center justify-between gap-2 text-sm">
            <code className="text-xs">{path}</code>
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Download ${{ path }}`}
              onClick={() => downloadBase64File(`${caseId}-${path}`, base64)}
            >
              <DownloadIcon className="size-3.5" />
            </Button>
          </li>
        ))}
      </ul>
    </SettingsRow>
  );
}

function SearchResults({ events }: { readonly events: ReadonlyArray<TeamRelayFoundEvent> }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <SettingsRow
      title={gt`${plural({ count: events.length }, { one: part`${{ count: events.length }} result`, other: part`${{ count: events.length }} results` })}`}
      description={
        events.length >= 500 ? gt`Showing the first 500. Narrow the filters to see the rest.` : null
      }
    >
      <ul className="grid max-h-96 gap-2 overflow-y-auto px-4 pb-3">
        {events.map((found) => (
          <li key={found.event.id} className="grid gap-0.5 rounded-md border px-3 py-2 text-sm">
            <span className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
              {formatDateTimeTimestamp(found.receivedAt, timestampFormat)}
              <span>{gt`kind ${{ kind: found.event.kind }}`}</span>
              <code>{found.event.pubkey.slice(0, 12)}</code>
              {found.channel ? <code>#{found.channel.id}</code> : null}
              {found.hiddenAt ? (
                <Badge variant="outline">
                  <T>Deleted</T>
                </Badge>
              ) : null}
              {found.supersededBy ? (
                <Badge variant="outline">
                  <T>Edited</T>
                </Badge>
              ) : null}
            </span>
            <span className="whitespace-pre-wrap break-words">{found.event.content}</span>
          </li>
        ))}
      </ul>
    </SettingsRow>
  );
}

const SCOPE_LABELS = {
  org: msg("Whole org"),
  channel_kind: msg("Channel kind"),
  channel: msg("One channel"),
} as const satisfies Record<TeamRelayRetentionScope, unknown>;

const CHANNEL_KIND_LABELS = {
  public: msg("Public channels"),
  private: msg("Private channels"),
  dm: msg("Direct messages"),
  t3_thread: msg("Shared threads"),
} as const satisfies Record<TeamRelayChannelKind, unknown>;

const CHANNEL_KINDS: ReadonlyArray<TeamRelayChannelKind> = ["public", "private", "dm", "t3_thread"];
const SCOPES: ReadonlyArray<TeamRelayRetentionScope> = ["org", "channel_kind", "channel"];

/** Retention for relay Admins to read and Super Admins to set. The default keeps everything. */
export function TeamRelayRetentionSection({
  environmentId,
  retention,
  myRole,
}: {
  readonly environmentId: EnvironmentId;
  readonly retention: ReadonlyArray<TeamRelayRetentionPolicy>;
  readonly myRole: TeamRelayOrgRole;
}) {
  const gt = useGT();
  const messages = useMessages();
  const admin = useTeamRelayAdmin(environmentId);
  const [scope, setScope] = useState<TeamRelayRetentionScope>("org");
  const [target, setTarget] = useState("");
  const [days, setDays] = useState("");
  const keepDays = days.trim() === "" ? null : Number(days);
  const daysValid = keepDays === null || (Number.isInteger(keepDays) && keepDays >= 1);
  const targetValid = scope === "org" || target.trim() !== "";
  const policyTarget = (policy: TeamRelayRetentionPolicy) =>
    policy.scope === "org"
      ? messages(SCOPE_LABELS.org)
      : policy.scope === "channel_kind" && policy.target in CHANNEL_KIND_LABELS
        ? messages(CHANNEL_KIND_LABELS[policy.target as TeamRelayChannelKind])
        : `#${policy.target}`;
  const save = async () => {
    if (!daysValid || !targetValid) return;
    const saved = await admin.act({
      _tag: "setRetention",
      scope,
      target: scope === "org" ? "" : target.trim(),
      keepDays,
    });
    if (saved) setDays("");
  };
  return (
    <SettingsSection id="team-relay-retention" title={gt`Retention`}>
      {retention.length === 0 ? (
        <SettingsRow title={gt`Everything is kept`} description={gt`No retention policy is set.`} />
      ) : (
        retention.map((policy) => (
          <SettingsRow
            key={`${policy.scope}:${policy.target}`}
            title={policyTarget(policy)}
            description={
              policy.keepDays === null
                ? gt`Kept forever`
                : gt`Deleted after ${plural({ count: policy.keepDays }, { one: part`${{ count: policy.keepDays }} day`, other: part`${{ count: policy.keepDays }} days` })}, unless a legal hold covers it`
            }
          />
        ))
      )}
      {myRole === "super_admin" ? (
        <SettingsRow
          title={gt`Set a policy`}
          description={gt`The most specific policy wins. Leave days empty to keep forever.`}
          control={
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={scope}
                onValueChange={(value) => {
                  if (!value) return;
                  setScope(value as TeamRelayRetentionScope);
                  setTarget(value === "channel_kind" ? "public" : "");
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Applies to`}>
                  <SelectValue>{messages(SCOPE_LABELS[scope])}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {SCOPES.map((option) => (
                    <SelectItem key={option} value={option}>
                      {messages(SCOPE_LABELS[option])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {scope === "channel_kind" ? (
                <Select
                  value={target}
                  onValueChange={(value) => value && setTarget(value as string)}
                >
                  <SelectTrigger size="sm" aria-label={gt`Channel kind`}>
                    <SelectValue>
                      {target in CHANNEL_KIND_LABELS
                        ? messages(CHANNEL_KIND_LABELS[target as TeamRelayChannelKind])
                        : null}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {CHANNEL_KINDS.map((kind) => (
                      <SelectItem key={kind} value={kind}>
                        {messages(CHANNEL_KIND_LABELS[kind])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : scope === "channel" ? (
                <Input
                  aria-label={gt`Channel ID`}
                  placeholder={gt`Channel ID`}
                  className="w-40"
                  value={target}
                  onChange={(e) => setTarget(e.currentTarget.value)}
                />
              ) : null}
              <Input
                aria-label={gt`Days to keep`}
                placeholder={gt`Days`}
                inputMode="numeric"
                className="w-20"
                value={days}
                onChange={(e) => setDays(e.currentTarget.value)}
              />
              <Button
                size="xs"
                disabled={admin.disabled || !daysValid || !targetValid}
                onClick={() => void save()}
              >
                <T context="verb, saves a retention policy">Set</T>
              </Button>
            </div>
          }
        />
      ) : null}
      <FailureNote failure={admin.failure} />
    </SettingsSection>
  );
}
