import { EnvironmentId } from "@harpia/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { UsagePage, type UsageRouteSearch } from "../components/usage/UsagePage";
import { isUsageTab } from "../components/usage/usagePagePreferences";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

function UsageRouteView() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <UsagePage
      search={search}
      onSearchChange={(next) => {
        void navigate({
          search: {
            tab: next.tab,
            env: next.env,
          },
          replace: true,
        });
      }}
    />
  );
}

export const Route = createFileRoute("/_chat/usage")({
  validateSearch: (raw: Record<string, unknown>): UsageRouteSearch => ({
    tab: isUsageTab(raw.tab) ? raw.tab : undefined,
    env: Option.getOrUndefined(decodeEnvironmentId(raw.env)),
  }),
  component: UsageRouteView,
});
