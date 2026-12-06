import { createTeamRelayEnvironmentAtoms } from "@t3tools/client-runtime/state/team-relay";

import { connectionAtomRuntime } from "../connection/runtime";

export const teamRelayEnvironment = createTeamRelayEnvironmentAtoms(connectionAtomRuntime);
