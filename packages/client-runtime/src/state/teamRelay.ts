import { TeamRelayError, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as Persistence from "../platform/persistence.ts";

/**
 * Team Relay (Labs) per environment: that server's key, who the relay says it belongs to, and
 * the org's people for relay Admins. Every action refreshes both, so Settings never shows a
 * stale role or status.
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
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  return {
    status,
    people,
    admin: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:admin",
      tag: WS_METHODS.teamRelayAdmin,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(people({ environmentId, input: {} }));
        }),
    }),
    rotateKey: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:rotate-key",
      tag: WS_METHODS.teamRelayRotateKey,
      scheduler: commandScheduler,
      concurrency: serialPerEnvironment,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(status({ environmentId, input: {} }));
          registry.refresh(people({ environmentId, input: {} }));
        }),
    }),
  };
}

const isTeamRelayError = Schema.is(TeamRelayError);

/** The relay's own words for a failed call, without the error's "Team Relay:" prefix. */
export function teamRelayFailure(error: unknown): string | null {
  if (isTeamRelayError(error)) return error.detail;
  return error instanceof Error ? error.message : null;
}
