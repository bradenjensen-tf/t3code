import type {
  TeamRelayHoldSpec,
  TeamRelayOrgRole,
  TeamRelayPerson,
  TeamRelaySearchFilters,
} from "@t3tools/contracts";

export const isRelayAdmin = (role: TeamRelayOrgRole) => role === "super_admin" || role === "admin";

export const isRelayGuest = (role: TeamRelayOrgRole) =>
  role === "multi_channel_guest" || role === "single_channel_guest";

/** Ids typed or pasted as a list: commas, spaces or new lines between them. */
function parseIdList(text: string): ReadonlyArray<string> {
  return [...new Set(text.split(/[\s,]+/).filter((id) => id !== ""))];
}

/** Event kinds as typed; null when one isn't a whole number in Nostr's range. */
function parseKinds(text: string): ReadonlyArray<number> | null {
  const parts = parseIdList(text);
  const kinds = parts.map(Number);
  return kinds.every((kind) => Number.isInteger(kind) && kind >= 0 && kind <= 65535) ? kinds : null;
}

/** A date input's day as the start or end of that UTC day; the relay filters on `received_at`. */
function dayBound(day: string, edge: "start" | "end"): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  return edge === "start" ? `${day}T00:00:00.000Z` : `${day}T23:59:59.999Z`;
}

export interface FilterForm {
  readonly custodians: ReadonlyArray<string>;
  readonly channels: ReadonlyArray<string>;
  readonly from: string;
  readonly to: string;
  readonly kinds: string;
  readonly text: string;
}

export const EMPTY_FILTER_FORM: FilterForm = {
  custodians: [],
  channels: [],
  from: "",
  to: "",
  kinds: "",
  text: "",
};

/** The relay's search filters for a form, leaving out what's blank; null if kinds don't parse. */
export function searchFilters(form: FilterForm): TeamRelaySearchFilters | null {
  const kinds = parseKinds(form.kinds);
  if (kinds === null) return null;
  const channels = form.channels;
  const from = dayBound(form.from, "start");
  const to = dayBound(form.to, "end");
  const text = form.text.trim();
  return {
    ...(form.custodians.length > 0 ? { custodians: form.custodians } : {}),
    ...(channels.length > 0 ? { channels } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(kinds.length > 0 ? { kinds } : {}),
    ...(text ? { text } : {}),
  };
}

export interface HoldForm {
  readonly caseId: string;
  readonly name: string;
  readonly custodians: ReadonlyArray<string>;
  readonly channels: ReadonlyArray<string>;
  readonly query: string;
  readonly from: string;
  readonly to: string;
}

export const EMPTY_HOLD_FORM: HoldForm = {
  caseId: "",
  name: "",
  custodians: [],
  channels: [],
  query: "",
  from: "",
  to: "",
};

/** A new hold from the form; null until it has a case id. */
export function holdSpec(form: HoldForm): TeamRelayHoldSpec | null {
  const caseId = form.caseId.trim();
  if (caseId === "") return null;
  const name = form.name.trim();
  const channels = form.channels;
  const query = form.query.trim();
  const from = dayBound(form.from, "start");
  const to = dayBound(form.to, "end");
  return {
    caseId,
    ...(name ? { name } : {}),
    ...(form.custodians.length > 0 ? { custodians: form.custodians } : {}),
    ...(channels.length > 0 ? { channels } : {}),
    ...(query ? { query } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
}

/** Who a picker or chip names: a relay person, or a compliance directory entry. */
export type NamedPerson = Pick<TeamRelayPerson, "id" | "displayName">;

/** A person's name for an id the relay gave us; the id itself when we can't see the person. */
export function personName(people: ReadonlyArray<NamedPerson> | null, id: string): string {
  return people?.find((person) => person.id === id)?.displayName ?? id;
}

/** Saves one export file. The relay sends file bytes as base64. */
export function downloadBase64File(filename: string, base64: string): void {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
