import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  IssueTrackerAccountId,
  IssueTrackerKind,
  ProjectId,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@harpia/contracts";

import {
  PRIMARY_TRACKER_ACCOUNT,
  connectedTrackerWorkspaces,
  decodeTrackerFilterValue,
  encodeTrackerFilterValue,
  issueListTargets,
  issuesSearchFromUrl,
  multiAccountTrackerWorkspaces,
  resolveAccountFilter,
} from "./issuesSearch.logic";

describe("issueListTargets", () => {
  it("leaves hidden projects out and skips an environment with every project hidden", () => {
    const laptop = EnvironmentId.make("laptop");
    const vps = EnvironmentId.make("vps");
    const projects = [
      { environmentId: laptop, id: ProjectId.make("web") },
      { environmentId: laptop, id: ProjectId.make("api") },
      { environmentId: vps, id: ProjectId.make("docs") },
    ];
    const input = { state: "open" } as const;
    const hidden = [
      [laptop, ProjectId.make("api")],
      [laptop, ProjectId.make("removed")],
      [vps, ProjectId.make("docs")],
    ] as const;
    expect(issueListTargets([laptop, vps], projects, hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api"] } },
    ]);
    // Before the project list loads, the saved choice still leaves its projects out.
    expect(issueListTargets([laptop, vps], [], hidden, input)).toEqual([
      { environmentId: laptop, input: { state: "open", excludeProjectIds: ["api", "removed"] } },
      { environmentId: vps, input: { state: "open", excludeProjectIds: ["docs"] } },
    ]);
    expect(issueListTargets([laptop, vps], projects, undefined, input)).toEqual([
      { environmentId: laptop, input },
      { environmentId: vps, input },
    ]);
  });
});

describe("multi-workspace Linear switcher helpers", () => {
  const envId = EnvironmentId.make("env-1");
  const linear = IssueTrackerKind.make("linear");
  const secondId = IssueTrackerAccountId.make("second-ws");
  const baseTracker: Omit<IssueTrackerConnection, "accountId" | "workspace" | "account"> = {
    tracker: linear,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
    connected: true,
    detail: null,
    scopes: [],
  };

  it("extracts connected multi-account Linear workspaces with linked project counts", () => {
    const list: IssueTrackerConnectionList = {
      trackers: [{ ...baseTracker, workspace: "bidchex", account: "jpster" }],
      accounts: [{ ...baseTracker, accountId: secondId, workspace: "harpia-ade", account: "joao" }],
      bindings: { [ProjectId.make("p1")]: { tracker: linear, scope: "BID" } },
      accountBindings: {
        [ProjectId.make("p2")]: { tracker: linear, accountId: secondId, scope: "HAR" },
      },
    };
    const all = connectedTrackerWorkspaces([[envId, list]]);
    const multi = multiAccountTrackerWorkspaces(all);
    expect(multi).toEqual([
      expect.objectContaining({
        label: "bidchex",
        account: "jpster",
        accountParam: PRIMARY_TRACKER_ACCOUNT,
        linkedProjectCount: 1,
      }),
      expect.objectContaining({
        label: "harpia-ade",
        account: "joao",
        accountParam: "second-ws",
        linkedProjectCount: 1,
      }),
    ]);
  });

  it("round-trips host + account filter values and resolves wire accountId", () => {
    const primaryVal = encodeTrackerFilterValue("linear.app", PRIMARY_TRACKER_ACCOUNT);
    expect(decodeTrackerFilterValue(primaryVal)).toEqual({
      host: "linear.app",
      account: PRIMARY_TRACKER_ACCOUNT,
    });
    expect(resolveAccountFilter(PRIMARY_TRACKER_ACCOUNT)).toBeNull();
    expect(resolveAccountFilter("second-ws")).toBe("second-ws");
    expect(resolveAccountFilter(undefined)).toBeUndefined();
    expect(issuesSearchFromUrl({ host: "linear.app", account: "second-ws" })).toMatchObject({
      host: "linear.app",
      account: "second-ws",
    });
    expect(issuesSearchFromUrl({ account: "second-ws" }).account).toBeUndefined();
  });
});
