import { createFileRoute } from "@tanstack/react-router";

import { TeamRelayChatPage } from "../components/teamRelay/TeamRelayChatPage";

export const Route = createFileRoute("/_chat/team-relay")({
  validateSearch: (search: Record<string, unknown>): { c?: string } =>
    typeof search.c === "string" ? { c: search.c } : {},
  component: TeamRelayChatPage,
});
