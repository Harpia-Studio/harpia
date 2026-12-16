import type { EnvironmentId, UsageProviderKind } from "@harpia/contracts";
import { useGT } from "gt-react";

import type { EnvironmentUsageStatus } from "../../state/usage";
import { UsageLimitsSection } from "./UsageLimits";

export function UsageLimitsTab({
  environments,
  selectedEnvironments,
  selectedEnvironmentIds,
  hiddenProviders,
  limitsNow,
}: {
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironments: readonly EnvironmentUsageStatus[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly limitsNow: number;
}) {
  const gt = useGT();

  if (selectedEnvironments.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {environments.length === 0
          ? gt`Connect an environment to see limits.`
          : gt`Select an environment to see limits.`}
      </p>
    );
  }

  return (
    <UsageLimitsSection
      selectedEnvironmentIds={selectedEnvironmentIds}
      hiddenProviders={hiddenProviders}
      now={limitsNow}
    />
  );
}
