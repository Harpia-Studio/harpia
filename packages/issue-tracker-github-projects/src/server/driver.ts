import * as Effect from "effect/Effect";

import * as GitHubProjectsApi from "./GitHubProjectsApi.ts";
import * as GitHubProjectsIssueTracker from "./GitHubProjectsIssueTracker.ts";

/**
 * GitHub Projects v2 tracker over GitHub GraphQL v4. Needs the platform HttpClient and the
 * server's `IssueTrackerHost` for the personal access token saved in Settings.
 */
export const make = GitHubProjectsIssueTracker.make.pipe(
  Effect.provideServiceEffect(GitHubProjectsApi.GitHubProjectsApi, GitHubProjectsApi.make),
);
