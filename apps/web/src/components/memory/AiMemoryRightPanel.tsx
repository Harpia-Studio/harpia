import type { ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, BrainIcon, RefreshCwIcon, SearchIcon, SettingsIcon } from "lucide-react";
import { useState } from "react";

import { aiMemoryEnvironment } from "../../state/aiMemory";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function AiMemoryRightPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );

  const [searchInput, setSearchInput] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [selectedScope, setSelectedScope] = useState<
    | {
        readonly workspace: string;
        readonly project: string;
        readonly label: string;
      }
    | "global"
    | null
  >(null);
  const [selectedPage, setSelectedPage] = useState<{
    readonly path: string;
    readonly workspace: string | undefined;
    readonly project: string | undefined;
  } | null>(null);

  const snapshotQuery = useEnvironmentQuery(
    aiMemoryEnvironment.snapshot({
      environmentId: threadRef.environmentId,
      input: {},
    }),
  );

  const linkQuery = useEnvironmentQuery(
    project
      ? aiMemoryEnvironment.projectLink({
          environmentId: threadRef.environmentId,
          input: { projectId: project.id, workspaceRoot: project.workspaceRoot },
        })
      : null,
  );

  const provider = snapshotQuery.data?.config.provider ?? "disabled";
  const resolvedLink = linkQuery.data;

  const activeWorkspace =
    selectedScope === "global" ? undefined : (selectedScope?.workspace ?? resolvedLink?.workspace);
  const activeProject =
    selectedScope === "global" ? undefined : (selectedScope?.project ?? resolvedLink?.project);

  const recentQuery = useEnvironmentQuery(
    provider !== "disabled" && submittedQuery.length === 0
      ? aiMemoryEnvironment.recent({
          environmentId: threadRef.environmentId,
          input: {
            ...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace }),
            ...(activeProject === undefined ? {} : { project: activeProject }),
            limit: 15,
          },
        })
      : null,
  );

  const searchQuery = useEnvironmentQuery(
    provider !== "disabled" && submittedQuery.length > 0
      ? aiMemoryEnvironment.query({
          environmentId: threadRef.environmentId,
          input: {
            query: submittedQuery,
            ...(selectedScope === "global"
              ? { global: true }
              : {
                  ...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace }),
                  ...(activeProject === undefined ? {} : { project: activeProject }),
                }),
            limit: 15,
          },
        })
      : null,
  );

  const pageQuery = useEnvironmentQuery(
    provider !== "disabled" && selectedPage !== null
      ? aiMemoryEnvironment.page({
          environmentId: threadRef.environmentId,
          input: {
            path: selectedPage.path,
            ...(selectedPage.workspace === undefined ? {} : { workspace: selectedPage.workspace }),
            ...(selectedPage.project === undefined ? {} : { project: selectedPage.project }),
          },
        })
      : null,
  );

  if (provider === "disabled") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <BrainIcon className="size-8 text-muted-foreground" />
        <div className="space-y-1">
          <p className="text-sm font-medium">
            <T>AI Memory is not configured</T>
          </p>
          <p className="max-w-xs text-xs text-muted-foreground">
            <T>
              Enable Akita CLI or a remote Akita HTTP endpoint in Settings to browse and search
              persistent project memory here.
            </T>
          </p>
        </div>
        <Button size="xs" variant="outline" render={<Link to="/settings/ai-memory" />}>
          <SettingsIcon className="size-3.5" />
          <T>Open AI Memory settings</T>
        </Button>
      </div>
    );
  }

  if (selectedPage !== null) {
    const page = pageQuery.data;
    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <Button size="xs" variant="ghost" onClick={() => setSelectedPage(null)}>
            <ArrowLeftIcon className="size-3.5" />
            <T>Back</T>
          </Button>
          <span className="truncate text-xs font-medium text-muted-foreground">
            {selectedPage.path}
          </span>
        </div>
        <div className="flex-1 overflow-y-auto p-4">
          {pageQuery.isPending ? (
            <p className="text-xs text-muted-foreground">
              <T>Loading page...</T>
            </p>
          ) : pageQuery.error ? (
            <p className="text-xs text-destructive">{pageQuery.error}</p>
          ) : page ? (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold">{page.title}</h3>
              <pre className="whitespace-pre-wrap break-words font-mono text-xs text-foreground">
                {page.content}
              </pre>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  const activeList = submittedQuery.length > 0 ? searchQuery : recentQuery;
  const hits = activeList.data?.hits ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2 border-b border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <BrainIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate text-xs font-medium">
              {selectedScope === "global"
                ? gt`All projects`
                : selectedScope
                  ? `${selectedScope.workspace}/${selectedScope.project}`
                  : resolvedLink
                    ? `${resolvedLink.workspace}/${resolvedLink.project}`
                    : gt`AI Memory`}
            </span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            disabled={activeList.isPending}
            onClick={() => activeList.refresh()}
            aria-label={gt`Refresh memory`}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>

        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            setSubmittedQuery(searchInput.trim());
          }}
        >
          <Input
            size="sm"
            value={searchInput}
            onChange={(event) => {
              const next = event.target.value;
              setSearchInput(next);
              if (next.trim().length === 0) {
                setSubmittedQuery("");
              }
            }}
            placeholder={gt`Search project memory...`}
          />
          <Button size="xs" type="submit" variant="outline" aria-label={gt`Search`}>
            <SearchIcon className="size-3.5" />
          </Button>
        </form>

        {resolvedLink ? (
          <div className="flex flex-wrap items-center gap-1">
            <Button
              size="xs"
              variant={selectedScope === null ? "secondary" : "ghost"}
              onClick={() => setSelectedScope(null)}
            >
              {resolvedLink.project}
            </Button>
            {resolvedLink.repoLinks.map((repo) => (
              <Button
                key={repo.relativePath}
                size="xs"
                variant={
                  selectedScope !== "global" && selectedScope?.label === repo.relativePath
                    ? "secondary"
                    : "ghost"
                }
                onClick={() =>
                  setSelectedScope({
                    workspace: repo.workspace,
                    project: repo.project,
                    label: repo.relativePath,
                  })
                }
              >
                {repo.relativePath}
              </Button>
            ))}
            <Button
              size="xs"
              variant={selectedScope === "global" ? "secondary" : "ghost"}
              onClick={() => setSelectedScope("global")}
            >
              <T>Global</T>
            </Button>
          </div>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        {activeList.isPending ? (
          <p className="text-xs text-muted-foreground">
            <T>Loading memory...</T>
          </p>
        ) : activeList.error ? (
          <p className="text-xs text-destructive">{activeList.error}</p>
        ) : hits.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {submittedQuery.length > 0 ? (
              <T>No matching memory pages found.</T>
            ) : (
              <T>No recent memory pages recorded for this scope yet.</T>
            )}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {hits.map((hit) => (
              <button
                key={`${hit.workspace ?? ""}/${hit.project ?? ""}/${hit.path}`}
                type="button"
                className="flex flex-col gap-1 rounded-md border border-border bg-card p-2.5 text-left transition-colors hover:bg-accent/50"
                onClick={() =>
                  setSelectedPage({
                    path: hit.path,
                    workspace: hit.workspace ?? activeWorkspace,
                    project: hit.project ?? activeProject,
                  })
                }
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium">{hit.title}</span>
                  {hit.project ? <Badge variant="secondary">{hit.project}</Badge> : null}
                </div>
                <span className="truncate font-mono text-2xs text-muted-foreground">
                  {hit.path}
                </span>
                {hit.snippet ? (
                  <p className="line-clamp-2 text-xs text-muted-foreground">{hit.snippet}</p>
                ) : null}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
