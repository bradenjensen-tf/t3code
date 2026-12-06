import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { useEnvironments } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { teamRelayEnvironment } from "~/state/teamRelay";

/**
 * The environment whose server talks to the Team Relay for this client: the first connected one
 * with the Labs flag on and a relay URL. Chat and sharing go through that server's own key.
 */
export function useTeamRelayChatEnvironmentId(): EnvironmentId | null {
  const { environments } = useEnvironments();
  return (
    environments.find(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.settings.teamRelayEnabled === true &&
        environment.serverConfig.settings.teamRelayUrl.trim() !== "",
    )?.environmentId ?? null
  );
}

/** Whether a thread on this environment can be shared on the Team Relay by this client. */
export const canShareOnTeamRelayAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const settings = get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings;
    return (
      settings?.teamRelayEnabled === true &&
      settings.teamRelayUrl.trim() !== "" &&
      get(teamRelayEnvironment.threadShareAction.permissionAtom(environmentId))
    );
  }).pipe(Atom.withLabel(`team-relay:can-share:${environmentId}`)),
);
