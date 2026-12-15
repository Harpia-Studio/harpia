import { useAtom, useAtomValue } from "@effect/atom-react";
import type { CollabThreadSummary, EnvironmentId } from "@harpia/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  CheckCircle2Icon,
  LayersIcon,
  MapPinIcon,
  SearchIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SquarePenIcon,
  UsersIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import {
  collabEnvironment,
  creatingCollabThreadAtom,
  selectedCollabThreadIdAtom,
} from "../../state/collab";
import { usePrimaryEnvironment } from "../../state/environments";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SidebarContent, SidebarGroup, SidebarInput, useSidebarMobile } from "../ui/sidebar";

function formatShortAge(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "now";
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function CollabSidebarContent() {
  const navigate = useNavigate();
  const environment = usePrimaryEnvironment();
  const { isMobile, setOpenMobile } = useSidebarMobile();

  if (!environment) {
    return (
      <SidebarContent>
        <div className="px-4 py-6 text-xs text-sidebar-muted-foreground">
          <T>Loading environment...</T>
        </div>
      </SidebarContent>
    );
  }

  return (
    <CollabSidebarInner
      environmentId={environment.environmentId}
      onOpenSettings={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({ to: "/settings/collab" });
      }}
      onSelectThread={() => {
        if (isMobile) setOpenMobile(false);
      }}
    />
  );
}

function CollabThreadRow(props: {
  readonly environmentId: EnvironmentId;
  readonly thread: CollabThreadSummary;
  readonly isActive: boolean;
  readonly onSelect: () => void;
}) {
  const { environmentId, thread, isActive, onSelect } = props;
  const detailResult = useAtomValue(
    collabEnvironment.threadDetail({ environmentId, input: { threadId: thread.threadId } }),
  );
  const detail = AsyncResult.isSuccess(detailResult) ? detailResult.value : null;
  const totalArtifacts = detail ? detail.revisions.length : thread.revisionCount;
  const approvedArtifacts = detail
    ? detail.revisions.filter((rev) =>
        detail.verdicts.some((v) => v.revisionId === rev.revisionId && v.verdict === "approved"),
      ).length
    : null;
  const allApproved =
    approvedArtifacts !== null && totalArtifacts > 0 && approvedArtifacts === totalArtifacts;

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "w-full rounded-md px-2.5 py-2 text-left transition-colors",
        isActive
          ? "bg-sidebar-row-selected text-sidebar-foreground"
          : "text-sidebar-foreground hover:bg-sidebar-row-hover",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-sm font-medium">{thread.title}</span>
        <span className="shrink-0 text-3xs text-sidebar-muted-foreground">
          {formatShortAge(thread.updatedAt)}
        </span>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-2xs text-sidebar-muted-foreground">
        <div className="flex min-w-0 items-center gap-2">
          {totalArtifacts > 0 ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 font-medium",
                allApproved ? "text-success" : "text-sidebar-muted-foreground",
              )}
            >
              {allApproved ? (
                <CheckCircle2Icon className="size-3 text-success" />
              ) : (
                <LayersIcon className="size-3" />
              )}
              {approvedArtifacts !== null
                ? `${approvedArtifacts}/${totalArtifacts}`
                : `${totalArtifacts}`}
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1">
            <UsersIcon className="size-3" />
            {thread.memberCount}
          </span>
        </div>
        {thread.openPinCount > 0 ? (
          <Badge variant="warning" size="sm">
            <MapPinIcon className="size-2.5" />
            {thread.openPinCount}
          </Badge>
        ) : null}
      </div>
    </button>
  );
}

function CollabSidebarInner(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpenSettings: () => void;
  readonly onSelectThread: () => void;
}) {
  const gt = useGT();
  const { environmentId, onOpenSettings, onSelectThread } = props;

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const threadsResult = useAtomValue(collabEnvironment.threads({ environmentId, input: {} }));

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const threads = AsyncResult.isSuccess(threadsResult) ? threadsResult.value : [];

  const [selectedThreadId, setSelectedThreadId] = useAtom(selectedCollabThreadIdAtom);
  const [creatingThread, setCreatingThread] = useAtom(creatingCollabThreadAtom);
  const activeThreadId = creatingThread ? null : (selectedThreadId ?? threads[0]?.threadId ?? null);

  const [searchQuery, setSearchQuery] = useState("");

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredThreads = normalizedQuery
    ? threads.filter(
        (t) =>
          t.title.toLowerCase().includes(normalizedQuery) ||
          t.description.toLowerCase().includes(normalizedQuery),
      )
    : threads;

  return (
    <SidebarContent
      className="min-h-full"
      fixedHeader={
        <SidebarGroup className="z-[1]">
          <div className="isolate flex items-center gap-1">
            <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
              <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
              <SidebarInput
                nativeInput
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.currentTarget.value)}
                placeholder={gt`Search collab`}
                aria-label={gt`Search Collab threads`}
                className="min-w-0 flex-1"
              />
            </div>
            <SidebarHeaderIconButton
              aria-label={gt`New Collab Thread`}
              label={gt`New Collab Thread`}
              disabled={!status?.connected}
              onClick={() => {
                setCreatingThread(true);
                onSelectThread();
              }}
            >
              <SquarePenIcon className="size-4" />
            </SidebarHeaderIconButton>
          </div>
        </SidebarGroup>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col justify-between px-2 pb-2">
        <div className="space-y-1">
          {AsyncResult.isInitial(statusResult) ? (
            <p className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
              <T>Loading Collab...</T>
            </p>
          ) : !status?.connected ? (
            <div className="mx-1 mt-2 space-y-2.5 rounded-lg border border-sidebar-border/80 bg-sidebar-control-surface p-3 text-center">
              <ShieldCheckIcon className="mx-auto size-5 text-sidebar-muted-foreground" />
              <p className="text-xs text-sidebar-muted-foreground">
                <T>Connect to a Collab Server to collaborate with your team.</T>
              </p>
              <Button size="xs" variant="outline" className="w-full" onClick={onOpenSettings}>
                <SettingsIcon className="size-3" />
                <T>Configure Collab</T>
              </Button>
            </div>
          ) : filteredThreads.length === 0 ? (
            <p className="px-3 py-8 text-center text-xs text-sidebar-muted-foreground">
              {normalizedQuery ? (
                <T>No matching Collab threads.</T>
              ) : (
                <T>No Collab threads yet. Click the compose icon above to start one.</T>
              )}
            </p>
          ) : (
            filteredThreads.map((thread) => (
              <CollabThreadRow
                key={thread.threadId}
                environmentId={environmentId}
                thread={thread}
                isActive={thread.threadId === activeThreadId}
                onSelect={() => {
                  setCreatingThread(false);
                  setSelectedThreadId(thread.threadId);
                  onSelectThread();
                }}
              />
            ))
          )}
        </div>

        {status?.connected ? (
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-sidebar-border/60 px-2 pt-2 text-2xs text-sidebar-muted-foreground">
            <span className="truncate">{status.displayName}</span>
            <Badge variant="success" size="sm">
              <T>PQC E2E</T>
            </Badge>
          </div>
        ) : null}
      </div>
    </SidebarContent>
  );
}
