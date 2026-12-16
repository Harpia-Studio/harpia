import { useAtomValue } from "@effect/atom-react";
import { createIssueTrackerEnvironmentAtoms } from "@harpia/client-runtime/state/issue-trackers";
import { selectEnvironmentQueryData } from "@harpia/client-runtime/state/runtime";
import type { EnvironmentId, IssueTrackerConnectionList } from "@harpia/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const issueTrackerEnvironment = createIssueTrackerEnvironmentAtoms(connectionAtomRuntime);

const emptyConnectionsAtom = Atom.make<
  ReadonlyArray<readonly [EnvironmentId, IssueTrackerConnectionList]>
>([]);

const connectionsByEnvironmentIds = Atom.family((key: string) => {
  const ids = JSON.parse(key) as ReadonlyArray<EnvironmentId>;
  if (ids.length === 0) return emptyConnectionsAtom;
  return Atom.make((get) =>
    ids.flatMap((environmentId) => {
      const data = selectEnvironmentQueryData(
        get(issueTrackerEnvironment.connections({ environmentId, input: {} })),
      );
      return data ? [[environmentId, data] as const] : [];
    }),
  );
});

export function useIssueTrackerConnections(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<readonly [EnvironmentId, IssueTrackerConnectionList]> {
  const key = JSON.stringify(environmentIds);
  return useAtomValue(connectionsByEnvironmentIds(key));
}
