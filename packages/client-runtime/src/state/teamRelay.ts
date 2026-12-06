import { TeamRelayError, WS_METHODS, type EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * Team Relay (Labs) per environment: that server's key, who the relay says it belongs to, the
 * org's people and org admin for relay Admins, and legal holds for Compliance Officers. Every
 * action refreshes them all, so Settings never shows a stale role, grant or session.
 */
export function createTeamRelayEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const status = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:status",
    tag: WS_METHODS.teamRelayStatus,
  });
  const people = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:people",
    tag: WS_METHODS.teamRelayPeople,
  });
  const org = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:org",
    tag: WS_METHODS.teamRelayOrg,
  });
  const holds = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:team-relay:holds",
    tag: WS_METHODS.teamRelayHolds,
  });
  const refreshAll = (environmentId: EnvironmentId, registry: AtomRegistry.AtomRegistry) =>
    Effect.sync(() => {
      registry.refresh(status({ environmentId, input: {} }));
      registry.refresh(people({ environmentId, input: {} }));
      registry.refresh(org({ environmentId, input: {} }));
      registry.refresh(holds({ environmentId, input: {} }));
    });
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    status,
    people,
    org,
    holds,
    /** Hold history, search and export; the relay audits each, so they run on demand. */
    compliance: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:compliance",
      tag: WS_METHODS.teamRelayCompliance,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
    }),
    admin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:admin",
      tag: WS_METHODS.teamRelayAdmin,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshAll(environmentId, registry),
    }),
    rotateKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:rotate-key",
      tag: WS_METHODS.teamRelayRotateKey,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) => refreshAll(environmentId, registry),
    }),
  };
}

const isTeamRelayError = Schema.is(TeamRelayError);

/** The relay's own words for a failed call, without the error's "Team Relay:" prefix. */
export function teamRelayFailure(error: unknown): string | null {
  if (isTeamRelayError(error)) return error.detail;
  return error instanceof Error ? error.message : null;
}
