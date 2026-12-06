import { createFileRoute, Navigate } from "@tanstack/react-router";

import { TeamRelaySettingsPanel } from "../components/settings/TeamRelaySettings";
import { useHasTeamRelayEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/team-relay")({
  component: TeamRelaySettingsRoute,
});

function TeamRelaySettingsRoute() {
  const enabled = useHasTeamRelayEnvironment();
  // Only redirect once every environment reported settings; one may have it on after another loads.
  const { isReady, environments } = useEnvironments();
  const allReported =
    isReady && environments.every((environment) => environment.serverConfig !== null);
  if (!enabled && allReported) return <Navigate to="/settings/labs" replace />;
  return <TeamRelaySettingsPanel />;
}
