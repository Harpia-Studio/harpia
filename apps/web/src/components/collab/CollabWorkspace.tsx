import { useAtom, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@harpia/client-runtime/state/runtime";
import type {
  CollabPinTarget,
  CollabRevision,
  CollabSpatialPin,
  EnvironmentId,
} from "@harpia/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import {
  BotIcon,
  BoxSelectIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DatabaseIcon,
  EyeIcon,
  EyeOffIcon,
  LayersIcon,
  MapPinIcon,
  MessageSquareIcon,
  MousePointer2Icon,
  PencilIcon,
  RefreshCwIcon,
  SendIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  collabEnvironment,
  creatingCollabThreadAtom,
  selectedCollabThreadIdAtom,
} from "../../state/collab";
import { StudioDbArtifactCard, type StudioDbOverlayPin } from "../chat/StudioDbArtifactCard";
import { StudioUiArtifactCard, type StudioUiOverlayPin } from "../chat/StudioUiArtifactCard";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { StudioTooltip } from "./StudioTooltip";

function artifactKeyOf(rev: CollabRevision): string {
  return (
    rev.dbManifest?.artifactId ??
    rev.uiManifest?.artifactId ??
    `${rev.domain}:${rev.title.trim().toLowerCase()}`
  );
}

export function CollabWorkspace(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpenSettings?: () => void;
  readonly onForkPinToAgentChat?: (prompt: string) => void;
}) {
  const { environmentId, onOpenSettings, onForkPinToAgentChat } = props;

  const statusResult = useAtomValue(collabEnvironment.status({ environmentId, input: {} }));
  const threadsResult = useAtomValue(collabEnvironment.threads({ environmentId, input: {} }));
  const membersResult = useAtomValue(collabEnvironment.members({ environmentId, input: {} }));

  const status = AsyncResult.isSuccess(statusResult) ? statusResult.value : null;
  const threads = AsyncResult.isSuccess(threadsResult) ? threadsResult.value : [];
  const members = AsyncResult.isSuccess(membersResult) ? membersResult.value : [];

  const [selectedThreadId, setSelectedThreadId] = useAtom(selectedCollabThreadIdAtom);
  const [creatingThread, setCreatingThread] = useAtom(creatingCollabThreadAtom);
  const activeThreadId =
    !creatingThread && selectedThreadId && threads.some((t) => t.threadId === selectedThreadId)
      ? selectedThreadId
      : !creatingThread
        ? (threads[0]?.threadId ?? null)
        : null;

  if (AsyncResult.isInitial(statusResult)) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground">
        <T>Loading Collab...</T>
      </div>
    );
  }

  if (!status?.connected) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <ShieldCheckIcon className="size-8 text-muted-foreground" />
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-foreground">
            <T>Harpia Collab Server</T>
          </h2>
          <p className="max-w-sm text-xs text-muted-foreground">
            <T>
              Connect to a Post-Quantum encrypted Collab Server to share UI Studio designs and DB
              diagrams with teammates, drop right-click spatial pin tickets, and collect verdicts.
            </T>
          </p>
        </div>
        {onOpenSettings ? (
          <Button size="sm" onClick={onOpenSettings}>
            <T>Configure in Settings -&gt; Collab</T>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-background text-foreground">
      {creatingThread || !activeThreadId ? (
        <NewCollabThreadCanvas
          environmentId={environmentId}
          members={members}
          onCreated={(threadId) => {
            setSelectedThreadId(threadId);
            setCreatingThread(false);
          }}
        />
      ) : (
        <CollabThreadPane
          key={activeThreadId}
          environmentId={environmentId}
          threadId={activeThreadId}
          currentUserId={status.userId}
          members={members}
          onForkPinToAgentChat={onForkPinToAgentChat}
        />
      )}
    </div>
  );
}

function NewCollabThreadCanvas(props: {
  readonly environmentId: EnvironmentId;
  readonly members: ReadonlyArray<{ readonly userId: string; readonly displayName: string }>;
  readonly onCreated: (threadId: string) => void;
}) {
  const gt = useGT();
  const { environmentId, members, onCreated } = props;
  const [title, setTitle] = useState("");
  const [firstMessage, setFirstMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async () => {
    const cleanTitle = title.trim() || firstMessage.trim().slice(0, 64);
    if (submitting || !cleanTitle) return;
    setSubmitting(true);
    const created = await runAtomCommand(appAtomRegistry, collabEnvironment.createThread, {
      environmentId,
      input: {
        title: cleanTitle,
        memberUserIds: members.map((m) => m.userId),
      },
    });
    if (created._tag === "Success") {
      if (firstMessage.trim()) {
        await runAtomCommand(appAtomRegistry, collabEnvironment.sendMessage, {
          environmentId,
          input: { threadId: created.value.threadId, body: firstMessage.trim() },
        });
      }
      setSubmitting(false);
      onCreated(created.value.threadId);
    } else {
      setSubmitting(false);
      toastManager.add({
        type: "error",
        title: gt`Failed to create Collab thread`,
        description: String(created.cause),
      });
    }
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between border-b border-border px-4 wco:pr-(--workspace-native-controls-inset)">
        <span className="text-sm font-semibold text-foreground">
          <T>New Collab Thread</T>
        </span>
        <Badge variant="secondary">{members.length} members</Badge>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <div className="w-full max-w-xl space-y-4">
          <div className="space-y-1 text-center">
            <h2 className="text-base font-semibold text-foreground">
              <T>Start a team collaboration thread</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              <T>
                Discuss UI designs, database schemas, and spatial pins in one end-to-end encrypted
                chat.
              </T>
            </p>
          </div>
          <div className="space-y-2.5 rounded-xl border border-border bg-card p-3 shadow-sm">
            <Input
              size="sm"
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={gt`Thread title (e.g. Mobile Home Header)`}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (title.trim() || firstMessage.trim())) {
                  void handleSubmit();
                }
              }}
            />
            <div className="flex items-center gap-2">
              <Input
                size="sm"
                value={firstMessage}
                onChange={(e) => setFirstMessage(e.target.value)}
                placeholder={gt`Write your first message (optional)...`}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (title.trim() || firstMessage.trim())) {
                    void handleSubmit();
                  }
                }}
              />
              <Button
                size="sm"
                disabled={submitting || (!title.trim() && !firstMessage.trim())}
                onClick={() => void handleSubmit()}
              >
                <SendIcon className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function CollabThreadPane(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly currentUserId: string | null;
  readonly members: ReadonlyArray<{ readonly userId: string; readonly displayName: string }>;
  readonly onForkPinToAgentChat?: ((prompt: string) => void) | undefined;
}) {
  const gt = useGT();
  const { environmentId, threadId, currentUserId, members, onForkPinToAgentChat } = props;

  const detailResult = useAtomValue(
    collabEnvironment.threadDetail({ environmentId, input: { threadId } }),
  );
  const detail = AsyncResult.isSuccess(detailResult) ? detailResult.value : null;

  // Deduplicate revisions by artifact identity so updating a DB/UI schema updates that artifact in place
  // instead of spawning duplicate artifact entries.
  const latestArtifacts: ReadonlyArray<CollabRevision> = (() => {
    if (!detail) return [];
    const byKey = new Map<string, CollabRevision>();
    const order: Array<string> = [];
    for (const rev of detail.revisions) {
      const key = artifactKeyOf(rev);
      if (!byKey.has(key)) order.push(key);
      byKey.set(key, rev);
    }
    return order.flatMap((key) => {
      const rev = byKey.get(key);
      return rev ? [rev] : [];
    });
  })();

  const [selectedArtifactKey, setSelectedArtifactKey] = useState<string | null>(null);
  const activeRevision: CollabRevision | null =
    (selectedArtifactKey
      ? latestArtifacts.find((r) => artifactKeyOf(r) === selectedArtifactKey)
      : undefined) ??
    latestArtifacts[latestArtifacts.length - 1] ??
    null;

  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const prevMessageCountRef = useRef(0);
  const [rightPanePct, setRightPanePct] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem("harpia-collab-right-pane-pct"));
      if (Number.isFinite(saved) && saved >= 28 && saved <= 75) return saved;
    } catch {
      // Ignore storage access errors.
    }
    return 50;
  });
  const [resizingSplit, setResizingSplit] = useState(false);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [pinsExpanded, setPinsExpanded] = useState(true);
  const [collabTool, setCollabTool] = useState<"interact" | "pin" | "area">("interact");
  const [dbTool, setDbTool] = useState<"interact" | "pin" | "edit">("interact");
  const [showPins, setShowPins] = useState(true);
  const [showResolvedPins, setShowResolvedPins] = useState(false);
  const [submittingVerdict, setSubmittingVerdict] = useState(false);
  const [unapproveOpen, setUnapproveOpen] = useState(false);
  const [unapproveReason, setUnapproveReason] = useState("");
  const [messageDraft, setMessageDraft] = useState("");
  const [pendingPin, setPendingPin] = useState<{
    readonly revisionId: string;
    readonly target: CollabPinTarget;
  } | null>(null);
  const [pendingPinComment, setPendingPinComment] = useState("");
  const [submittingPin, setSubmittingPin] = useState(false);
  const [sendingMessage, setSendingMessage] = useState(false);

  const runAddMember = (args: Parameters<typeof collabEnvironment.addMember.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.addMember, args);
  const runSendMessage = (args: Parameters<typeof collabEnvironment.sendMessage.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.sendMessage, args);
  const runCreatePin = (args: Parameters<typeof collabEnvironment.createPin.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.createPin, args);
  const runSetPinStatus = (args: Parameters<typeof collabEnvironment.setPinStatus.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.setPinStatus, args);
  const runSetVerdict = (args: Parameters<typeof collabEnvironment.setVerdict.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.setVerdict, args);
  const runPublishRevision = (args: Parameters<typeof collabEnvironment.publishRevision.run>[1]) =>
    runAtomCommand(appAtomRegistry, collabEnvironment.publishRevision, args);

  const activeDomain = activeRevision?.domain ?? null;

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- binds keyboard shortcuts (V/C/R/E/H/Escape) scoped to the active artifact domain
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "escape") {
        setCollabTool("interact");
        setDbTool("interact");
        setPendingPin(null);
        setUnapproveOpen(false);
      } else if (key === "v") {
        if (activeDomain === "db") setDbTool("interact");
        else if (activeDomain === "ui") setCollabTool("interact");
      } else if (key === "c") {
        if (activeDomain === "db") setDbTool((prev) => (prev === "pin" ? "interact" : "pin"));
        else if (activeDomain === "ui")
          setCollabTool((prev) => (prev === "pin" ? "interact" : "pin"));
      } else if (key === "r" && activeDomain === "ui") {
        setCollabTool((prev) => (prev === "area" ? "interact" : "area"));
      } else if (key === "e" && activeDomain === "db") {
        setDbTool((prev) => (prev === "edit" ? "interact" : "edit"));
      } else if (key === "h") {
        setShowPins((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeDomain]);

  const messageCount = detail?.messages.length ?? 0;
  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- auto-scrolls the Discussion feed to the bottom when new messages are sent or received
  useEffect(() => {
    if (messageCount === 0) {
      prevMessageCountRef.current = 0;
      return;
    }
    const isInitialLoad = prevMessageCountRef.current === 0;
    if (messageCount > prevMessageCountRef.current) {
      chatEndRef.current?.scrollIntoView({ behavior: isInitialLoad ? "instant" : "smooth" });
    }
    prevMessageCountRef.current = messageCount;
  }, [messageCount]);

  if (AsyncResult.isFailure(detailResult)) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <p className="text-destructive">
          <T>Failed to load Collab thread.</T>
        </p>
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            appAtomRegistry.refresh(
              collabEnvironment.threadDetail({ environmentId, input: { threadId } }),
            )
          }
        >
          <RefreshCwIcon className="size-3" />
          <T>Retry</T>
        </Button>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        <T>Loading thread...</T>
      </div>
    );
  }

  const activePendingPinTarget =
    pendingPin && activeRevision && pendingPin.revisionId === activeRevision.revisionId
      ? pendingPin.target
      : null;

  const handleCreatePin = async () => {
    if (submittingPin || !activeRevision || !activePendingPinTarget || !pendingPinComment.trim())
      return;
    setSubmittingPin(true);
    const commentText = pendingPinComment.trim();
    const exit = await runCreatePin({
      environmentId,
      input: {
        threadId,
        revisionId: activeRevision.revisionId,
        target: activePendingPinTarget,
        comment: commentText,
      },
    });
    setSubmittingPin(false);
    if (exit._tag === "Success") {
      setActivePinId(exit.value.pinId);
      setPendingPin(null);
      setPendingPinComment("");
      setCollabTool("interact");
      setDbTool("interact");
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to post pin`,
        description: String(exit.cause),
      });
    }
  };

  const handleSendMessage = async () => {
    const body = messageDraft.trim();
    if (sendingMessage || !body) return;
    setSendingMessage(true);
    const exit = await runSendMessage({
      environmentId,
      input: { threadId: detail.thread.threadId, body },
    });
    setSendingMessage(false);
    if (exit._tag === "Success") {
      setMessageDraft("");
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to send message`,
        description: String(exit.cause),
      });
    }
  };

  const activeRevisionPins: ReadonlyArray<CollabSpatialPin> = detail.pins.filter(
    (p) => p.revisionId === activeRevision?.revisionId,
  );
  const openRevisionPins = activeRevisionPins.filter((p) => p.status === "open");
  const activeRevisionApprovals = detail.verdicts.filter(
    (v) => v.revisionId === activeRevision?.revisionId && v.verdict === "approved",
  );
  const currentUserApproved =
    currentUserId !== null && activeRevisionApprovals.some((v) => v.authorId === currentUserId);
  const selectedPin = activeRevisionPins.find((p) => p.pinId === activePinId) ?? null;

  const handleApproveArtifact = async () => {
    if (submittingVerdict || !activeRevision) return;
    setSubmittingVerdict(true);
    const exit = await runSetVerdict({
      environmentId,
      input: {
        threadId: detail.thread.threadId,
        revisionId: activeRevision.revisionId,
        verdict: "approved",
      },
    });
    setSubmittingVerdict(false);
    if (exit._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Failed to approve artifact`,
        description: String(exit.cause),
      });
    }
  };

  const handleUnapproveArtifact = async () => {
    const reason = unapproveReason.trim();
    if (submittingVerdict || !activeRevision || !reason) return;
    setSubmittingVerdict(true);
    const verdictExit = await runSetVerdict({
      environmentId,
      input: {
        threadId: detail.thread.threadId,
        revisionId: activeRevision.revisionId,
        verdict: "comment",
        note: reason,
      },
    });
    if (verdictExit._tag === "Success") {
      const domainLabel = activeRevision.domain === "db" ? "DB" : "UI";
      await runSendMessage({
        environmentId,
        input: {
          threadId: detail.thread.threadId,
          body: `[${domainLabel} · ${activeRevision.title}] Removed approval: ${reason}`,
        },
      });
      setUnapproveOpen(false);
      setUnapproveReason("");
    } else {
      toastManager.add({
        type: "error",
        title: gt`Failed to unapprove artifact`,
        description: String(verdictExit.cause),
      });
    }
    setSubmittingVerdict(false);
  };

  const handleCopyPinsForAgent = () => {
    if (!activeRevision || !onForkPinToAgentChat || openRevisionPins.length === 0) return;
    const lines: Array<string> = [
      `Address open spatial pins on "${activeRevision.title}" (${activeRevision.domain.toUpperCase()} r${activeRevision.revisionNumber}):`,
      "",
    ];
    openRevisionPins.forEach((pin, i) => {
      const loc =
        pin.target.kind === "ui-point"
          ? pin.target.widthPct && pin.target.heightPct
            ? `UI area on ${pin.target.variantId} (${Math.round(pin.target.xPct)}%, ${Math.round(pin.target.yPct)}%, ${Math.round(pin.target.widthPct)}%×${Math.round(pin.target.heightPct)}%)`
            : `UI point on ${pin.target.variantId} (${Math.round(pin.target.xPct)}%, ${Math.round(pin.target.yPct)}%)`
          : `DB table "${pin.target.tableName}"${pin.target.columnName ? `.${pin.target.columnName}` : ""}`;
      lines.push(`${i + 1}. [${loc}] (${pin.authorName}): ${pin.comment}`);
    });
    onForkPinToAgentChat(lines.join("\n"));
  };

  const overlayPins: ReadonlyArray<StudioUiOverlayPin> = showPins
    ? activeRevisionPins.flatMap((pin, idx) => {
        if (pin.target.kind !== "ui-point" || (!showResolvedPins && pin.status === "resolved")) {
          return [];
        }
        return [
          {
            pinId: pin.pinId,
            variantId: pin.target.variantId,
            index: idx + 1,
            xPct: pin.target.xPct,
            yPct: pin.target.yPct,
            ...(typeof pin.target.widthPct === "number" ? { widthPct: pin.target.widthPct } : {}),
            ...(typeof pin.target.heightPct === "number"
              ? { heightPct: pin.target.heightPct }
              : {}),
            status: pin.status,
            active: pin.pinId === activePinId,
          },
        ];
      })
    : [];

  const pendingOverlayPin =
    activePendingPinTarget && activePendingPinTarget.kind === "ui-point"
      ? {
          variantId: activePendingPinTarget.variantId,
          xPct: activePendingPinTarget.xPct,
          yPct: activePendingPinTarget.yPct,
          ...(typeof activePendingPinTarget.widthPct === "number"
            ? { widthPct: activePendingPinTarget.widthPct }
            : {}),
          ...(typeof activePendingPinTarget.heightPct === "number"
            ? { heightPct: activePendingPinTarget.heightPct }
            : {}),
        }
      : null;

  const dbOverlayPins: ReadonlyArray<StudioDbOverlayPin> = showPins
    ? activeRevisionPins.flatMap((pin, idx) => {
        if (pin.target.kind !== "db-table" || (!showResolvedPins && pin.status === "resolved")) {
          return [];
        }
        return [
          {
            pinId: pin.pinId,
            index: idx + 1,
            tableName: pin.target.tableName,
            columnName: pin.target.columnName ?? null,
            status: pin.status,
            active: pin.pinId === activePinId,
          },
        ];
      })
    : [];

  return (
    <div ref={splitContainerRef} className="flex min-w-0 flex-1 overflow-hidden">
      <section className="flex min-w-64 flex-1 flex-col">
        <div className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-border px-4">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">{detail.thread.title}</h2>
            {detail.thread.description ? (
              <p className="truncate text-2xs text-muted-foreground">{detail.thread.description}</p>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            {members
              .filter((m) => !detail.members.some((dm) => dm.userId === m.userId))
              .slice(0, 2)
              .map((m) => (
                <Button
                  key={m.userId}
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void runAddMember({
                      environmentId,
                      input: { threadId: detail.thread.threadId, userId: m.userId },
                    })
                  }
                >
                  + {m.displayName}
                </Button>
              ))}
            <Badge variant="secondary">{detail.members.length} members</Badge>
          </div>
        </div>

        {/* Row 2: Unified h-10 Artifact Switcher + Approval bar (zero horizontal scrollbar, pixel-aligned with Right Pane) */}
        {latestArtifacts.length > 0 && activeRevision ? (
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/15 px-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {latestArtifacts.length > 1 ? (
                <Menu>
                  <MenuTrigger
                    render={<Button size="xs" variant="outline" className="max-w-full min-w-0" />}
                  >
                    {activeRevision.domain === "db" ? (
                      <DatabaseIcon className="size-3 shrink-0 text-info" />
                    ) : (
                      <LayersIcon className="size-3 shrink-0 text-primary" />
                    )}
                    <span className="min-w-0 truncate">{activeRevision.title}</span>
                    <Badge variant="secondary" size="sm">
                      {latestArtifacts.length}
                    </Badge>
                    <ChevronDownIcon className="size-3 shrink-0 opacity-60" />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {latestArtifacts.map((rev) => {
                      const key = artifactKeyOf(rev);
                      const isActive = rev.revisionId === activeRevision.revisionId;
                      const revOpenPins = detail.pins.filter(
                        (p) => p.revisionId === rev.revisionId && p.status === "open",
                      ).length;
                      const isApproved = detail.verdicts.some(
                        (v) => v.revisionId === rev.revisionId && v.verdict === "approved",
                      );
                      return (
                        <MenuItem
                          key={key}
                          onClick={() => {
                            setSelectedArtifactKey(key);
                            setActivePinId(null);
                            setPendingPin(null);
                            setPendingPinComment("");
                            setCollabTool("interact");
                            setDbTool("interact");
                            setUnapproveOpen(false);
                          }}
                        >
                          {rev.domain === "db" ? (
                            <DatabaseIcon className="size-3.5 shrink-0 text-info" />
                          ) : (
                            <LayersIcon className="size-3.5 shrink-0 text-primary" />
                          )}
                          <span
                            className={`min-w-0 flex-1 truncate ${isActive ? "font-semibold text-foreground" : ""}`}
                          >
                            {rev.title}
                          </span>
                          {isApproved ? (
                            <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                          ) : revOpenPins > 0 ? (
                            <Badge variant="warning" size="sm">
                              {revOpenPins}
                            </Badge>
                          ) : null}
                        </MenuItem>
                      );
                    })}
                  </MenuPopup>
                </Menu>
              ) : (
                <div className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                  {activeRevision.domain === "db" ? (
                    <DatabaseIcon className="size-3.5 shrink-0 text-info" />
                  ) : (
                    <LayersIcon className="size-3.5 shrink-0 text-primary" />
                  )}
                  <span className="truncate">{activeRevision.title}</span>
                </div>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeRevisionApprovals.length > 0 && !currentUserApproved ? (
                <Badge variant="success" size="sm">
                  <CheckCircle2Icon className="size-3" />
                  {activeRevisionApprovals.length === 1
                    ? activeRevisionApprovals[0]?.authorName
                    : activeRevisionApprovals.length}
                </Badge>
              ) : null}
              {currentUserApproved ? (
                <StudioTooltip text={gt`Approved. Click to remove approval with a reason`}>
                  <Button
                    size="xs"
                    variant={unapproveOpen ? "destructive" : "secondary"}
                    disabled={submittingVerdict}
                    onClick={() => setUnapproveOpen((v) => !v)}
                  >
                    <CheckCircle2Icon className="size-3.5 text-success" />
                    <T>Approved</T>
                    <span className="opacity-70">
                      ·{" "}
                      {activeRevisionApprovals.length === 1
                        ? activeRevisionApprovals[0]?.authorName
                        : activeRevisionApprovals.length}
                    </span>
                  </Button>
                </StudioTooltip>
              ) : (
                <StudioTooltip text={gt`Mark this artifact as approved`}>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={submittingVerdict}
                    onClick={() => void handleApproveArtifact()}
                  >
                    <CheckCircle2Icon className="size-3.5 text-success" />
                    <T>Approve</T>
                  </Button>
                </StudioTooltip>
              )}
            </div>
          </div>
        ) : null}

        {/* Inset Unapprove Reason Card (no full-bleed seam) */}
        {unapproveOpen && currentUserApproved ? (
          <div className="mx-4 mt-3 shrink-0 space-y-2 rounded-xl border border-destructive/40 bg-card p-3 shadow-xs transition-[opacity,transform] duration-150 ease-out starting:scale-95 starting:opacity-0">
            <p className="text-xs font-medium text-foreground">
              <T>Remove approval (reason posts straight to chat):</T>
            </p>
            <Input
              size="sm"
              autoFocus
              value={unapproveReason}
              onChange={(e) => setUnapproveReason(e.target.value)}
              placeholder={gt`Why are you removing approval?`}
              onKeyDown={(e) => {
                if (e.key === "Enter" && unapproveReason.trim()) {
                  void handleUnapproveArtifact();
                }
              }}
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setUnapproveOpen(false);
                  setUnapproveReason("");
                }}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={submittingVerdict || !unapproveReason.trim()}
                onClick={() => void handleUnapproveArtifact()}
              >
                <T>Unapprove</T>
              </Button>
            </div>
          </div>
        ) : null}

        {/* Inset Collapsible Pins Card (never creates a misaligned horizontal seam across the split) */}
        {activeRevisionPins.length > 0 ? (
          <div className="mx-4 mt-3 shrink-0 overflow-hidden rounded-xl border border-border/70 bg-card/50">
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <button
                type="button"
                onClick={() => setPinsExpanded((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground transition-colors duration-100 hover:text-primary"
              >
                <ChevronRightIcon
                  className={`size-3.5 text-muted-foreground transition-transform duration-150 ease-out ${
                    pinsExpanded ? "rotate-90" : ""
                  }`}
                />
                <MapPinIcon className="size-3.5 text-primary" />
                <T>Pins</T>
                <Badge variant={openRevisionPins.length > 0 ? "warning" : "secondary"} size="sm">
                  {openRevisionPins.length} / {activeRevisionPins.length}
                </Badge>
              </button>

              <div className="flex items-center gap-1.5">
                {activeRevisionPins.some((p) => p.status === "resolved") ? (
                  <StudioTooltip text={gt`Show only open pins or include resolved ones`}>
                    <Button
                      size="xs"
                      variant={showResolvedPins ? "secondary" : "ghost"}
                      onClick={() => setShowResolvedPins((v) => !v)}
                    >
                      {showResolvedPins ? <T>All</T> : <T>Open</T>}
                    </Button>
                  </StudioTooltip>
                ) : null}
                {onForkPinToAgentChat && openRevisionPins.length > 0 ? (
                  <StudioTooltip text={gt`Queue open pins into an agent chat draft`}>
                    <Button size="xs" variant="outline" onClick={handleCopyPinsForAgent}>
                      <BotIcon className="size-3 text-primary" />
                      <T>Send to Agent</T>
                    </Button>
                  </StudioTooltip>
                ) : null}
              </div>
            </div>

            {pinsExpanded ? (
              <div className="max-h-48 space-y-1 overflow-y-auto border-t border-border/50 px-2 py-2">
                {(() => {
                  const filteredPins = activeRevisionPins
                    .map((pin, idx) => ({ pin, idx }))
                    .filter(({ pin }) => showResolvedPins || pin.status === "open");
                  if (filteredPins.length === 0) {
                    return (
                      <p className="px-2 py-1 text-2xs text-muted-foreground">
                        <T>All pins resolved. Toggle "Open" to inspect resolved pins.</T>
                      </p>
                    );
                  }
                  return filteredPins.map(({ pin, idx }) => {
                    const isSelected = pin.pinId === selectedPin?.pinId;
                    const dbTargetLabel =
                      pin.target.kind === "db-table"
                        ? pin.target.columnName
                          ? `${pin.target.tableName}.${pin.target.columnName}`
                          : pin.target.tableName
                        : null;
                    return (
                      <div
                        id={`collab-pin-${pin.pinId}`}
                        key={pin.pinId}
                        className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors duration-100 ${
                          isSelected ? "bg-muted/70 ring-1 ring-primary/50" : "hover:bg-muted/35"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => setActivePinId(isSelected ? null : pin.pinId)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          <Badge
                            variant={pin.status === "resolved" ? "secondary" : "warning"}
                            size="sm"
                          >
                            #{idx + 1}
                          </Badge>
                          {dbTargetLabel ? (
                            <span className="shrink-0 rounded-sm bg-muted/70 px-1.5 py-0.5 font-mono text-3xs text-foreground">
                              {dbTargetLabel}
                            </span>
                          ) : null}
                          <span className="shrink-0 font-semibold text-foreground">
                            {pin.authorName}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-muted-foreground">
                            {pin.comment}
                          </span>
                        </button>

                        <StudioTooltip
                          text={
                            pin.status === "resolved"
                              ? gt`Reopen this pin`
                              : gt`Mark this pin as resolved`
                          }
                        >
                          <Button
                            size="xs"
                            variant="ghost"
                            aria-label={
                              pin.status === "resolved" ? gt`Reopen pin` : gt`Resolve pin`
                            }
                            onClick={() =>
                              void runSetPinStatus({
                                environmentId,
                                input: {
                                  threadId: detail.thread.threadId,
                                  pinId: pin.pinId,
                                  status: pin.status === "resolved" ? "open" : "resolved",
                                },
                              }).then((exit) => {
                                if (exit._tag !== "Success") {
                                  toastManager.add({
                                    type: "error",
                                    title: gt`Failed to update pin status`,
                                    description: String(exit.cause),
                                  });
                                }
                              })
                            }
                          >
                            {pin.status === "resolved" ? (
                              <RefreshCwIcon className="size-3" />
                            ) : (
                              <CheckIcon className="size-3 text-success" />
                            )}
                          </Button>
                        </StudioTooltip>
                      </div>
                    );
                  });
                })()}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Dedicated Thread Chat (independent scroll + auto-scroll to latest message) */}
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
          <p className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider text-muted-foreground/80">
            <MessageSquareIcon className="size-3" />
            <T>Discussion</T>
          </p>
          {detail.messages.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Use Pin or Area in the toolbar on the right to annotate, or message your team here.
              </T>
            </p>
          ) : (
            detail.messages.map((msg) => (
              <div
                key={msg.messageId}
                className="rounded-xl border border-border/60 bg-card/40 px-3.5 py-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{msg.authorName}</span>
                  <span className="font-mono text-3xs text-muted-foreground">
                    {new Date(msg.createdAt).toLocaleTimeString()}
                  </span>
                </div>
                <p className="mt-1 whitespace-pre-wrap leading-relaxed text-foreground">
                  {msg.body}
                </p>
              </div>
            ))
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Composer */}
        <div className="flex shrink-0 items-center gap-2 border-t border-border bg-background px-4 py-3">
          <Input
            size="sm"
            value={messageDraft}
            onChange={(e) => setMessageDraft(e.target.value)}
            placeholder={gt`Write an encrypted message...`}
            onKeyDown={(e) => {
              if (e.key === "Enter" && messageDraft.trim()) {
                void handleSendMessage();
              }
            }}
          />
          <Button
            size="sm"
            disabled={sendingMessage || !messageDraft.trim()}
            onClick={() => void handleSendMessage()}
          >
            <SendIcon className="size-3.5" />
          </Button>
        </div>
      </section>

      {/* Draggable Split Resize Handle (double-click resets to 50/50) */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={gt`Resize Collab panels`}
        onDoubleClick={() => {
          setRightPanePct(50);
          try {
            window.localStorage.setItem("harpia-collab-right-pane-pct", "50");
          } catch {
            // Ignore storage errors.
          }
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          const container = splitContainerRef.current;
          if (!container) return;
          const handle = event.currentTarget;
          handle.setPointerCapture(event.pointerId);
          setResizingSplit(true);
          let latestPct = rightPanePct;
          const onMove = (moveEvent: PointerEvent) => {
            const rect = container.getBoundingClientRect();
            if (rect.width <= 0) return;
            const rawPct = ((rect.right - moveEvent.clientX) / rect.width) * 100;
            latestPct = Math.round(Math.max(28, Math.min(75, rawPct)) * 10) / 10;
            setRightPanePct(latestPct);
          };
          const onUp = () => {
            handle.removeEventListener("pointermove", onMove);
            handle.removeEventListener("pointerup", onUp);
            handle.removeEventListener("pointercancel", onUp);
            setResizingSplit(false);
            try {
              window.localStorage.setItem("harpia-collab-right-pane-pct", String(latestPct));
            } catch {
              // Ignore storage errors.
            }
          };
          handle.addEventListener("pointermove", onMove);
          handle.addEventListener("pointerup", onUp);
          handle.addEventListener("pointercancel", onUp);
        }}
        className={`group relative z-20 w-px shrink-0 cursor-col-resize bg-border transition-colors ${
          resizingSplit ? "bg-primary" : "hover:bg-primary/70"
        }`}
      >
        <div className="absolute inset-y-0 -right-1 -left-1" />
      </div>

      {/* Right Pane: Active Revision Studio (UI or DB) + Figma-style Spatial Collaboration */}
      <section
        style={{ width: `${rightPanePct}%` }}
        className={`relative flex min-w-80 shrink-0 flex-col bg-background ${
          resizingSplit ? "pointer-events-none select-none" : ""
        }`}
      >
        {activeRevision ? (
          <>
            <div className="drag-region flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-2 border-b border-border bg-background pl-3 pr-3 wco:pr-(--workspace-native-controls-inset) text-xs text-muted-foreground">
              <span className="flex min-w-0 items-center gap-1.5 truncate font-medium text-foreground">
                {activeRevision.domain === "db" ? (
                  <DatabaseIcon className="size-3.5 shrink-0 text-info" />
                ) : (
                  <LayersIcon className="size-3.5 shrink-0 text-primary" />
                )}
                <Badge variant="outline" size="sm">
                  {activeRevision.domain === "db" ? "DB" : "UI"}
                </Badge>
                <span className="truncate">{activeRevision.title}</span>
              </span>
            </div>

            <div
              className="relative min-h-0 flex-1"
              onContextMenu={(event) => {
                if (activeRevision.domain !== "db") return;
                const el = event.target as HTMLElement;
                const tableCard = el.closest("[data-db-table-card]");
                const tableName = tableCard?.getAttribute("data-db-table-name");
                if (!tableName) return;
                const colEl = el.closest("[data-db-column-name]");
                const columnName = colEl?.getAttribute("data-db-column-name") ?? undefined;
                event.preventDefault();
                setPendingPin({
                  revisionId: activeRevision.revisionId,
                  target: {
                    kind: "db-table",
                    tableName,
                    ...(columnName ? { columnName } : {}),
                  },
                });
              }}
            >
              {activeRevision.domain === "db" && activeRevision.dbManifest ? (
                <StudioDbArtifactCard
                  key={activeRevision.revisionId}
                  manifest={activeRevision.dbManifest}
                  mode="panel"
                  collabTool={dbTool}
                  collabPins={dbOverlayPins}
                  onCollabTablePin={({ tableName, columnName }) => {
                    setPendingPin({
                      revisionId: activeRevision.revisionId,
                      target: {
                        kind: "db-table",
                        tableName,
                        ...(columnName ? { columnName } : {}),
                      },
                    });
                  }}
                  onCollabPinSelect={(pinId) => {
                    setActivePinId(pinId);
                    setPinsExpanded(true);
                    window.requestAnimationFrame(() => {
                      document
                        .getElementById(`collab-pin-${pinId}`)
                        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                    });
                  }}
                  onPublishRevision={async (nextManifest, summary) => {
                    const exit = await runPublishRevision({
                      environmentId,
                      input: {
                        threadId: detail.thread.threadId,
                        domain: "db",
                        title: nextManifest.title,
                        note: summary,
                        dbManifest: nextManifest,
                      },
                    });
                    if (exit._tag === "Success") {
                      setSelectedArtifactKey(artifactKeyOf(exit.value));
                      setDbTool("interact");
                      toastManager.add({
                        type: "success",
                        title: gt`Published DB revision`,
                        description: summary,
                      });
                    } else {
                      toastManager.add({
                        type: "error",
                        title: gt`Failed to publish DB revision`,
                        description: String(exit.cause),
                      });
                      throw new Error(String(exit.cause));
                    }
                  }}
                  onSendDiffToAgent={onForkPinToAgentChat}
                  toolbarLeftExtra={
                    <div className="inline-flex shrink-0 items-center rounded-md bg-muted/70 p-0.5">
                      <StudioTooltip text={gt`Pan and drag tables around the canvas (V)`}>
                        <button
                          type="button"
                          onClick={() => setDbTool("interact")}
                          className={
                            dbTool === "interact"
                              ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                              : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          <MousePointer2Icon className="size-3" />
                          <T>Interact</T>
                          <span className="font-mono text-3xs opacity-50">V</span>
                        </button>
                      </StudioTooltip>
                      <StudioTooltip text={gt`Click any table or column to attach a comment (C)`}>
                        <button
                          type="button"
                          onClick={() => setDbTool((t) => (t === "pin" ? "interact" : "pin"))}
                          className={
                            dbTool === "pin"
                              ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                              : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          <MapPinIcon className="size-3" />
                          <T>Pin</T>
                          <span className="font-mono text-3xs opacity-50">C</span>
                        </button>
                      </StudioTooltip>
                      <StudioTooltip text={gt`Add, edit, or connect tables and columns (E)`}>
                        <button
                          type="button"
                          onClick={() => setDbTool((t) => (t === "edit" ? "interact" : "edit"))}
                          className={
                            dbTool === "edit"
                              ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                              : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          <PencilIcon className="size-3" />
                          <T>Edit</T>
                          <span className="font-mono text-3xs opacity-50">E</span>
                        </button>
                      </StudioTooltip>
                    </div>
                  }
                  headerExtra={
                    <StudioTooltip text={gt`Show or hide pin markers on tables (H)`}>
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={showPins ? gt`Hide pins` : gt`Show pins`}
                        onClick={() => setShowPins((v) => !v)}
                      >
                        {showPins ? (
                          <EyeIcon className="size-3.5" />
                        ) : (
                          <EyeOffIcon className="size-3.5 text-muted-foreground" />
                        )}
                      </Button>
                    </StudioTooltip>
                  }
                />
              ) : activeRevision.domain === "ui" && activeRevision.uiManifest ? (
                <StudioUiArtifactCard
                  key={activeRevision.revisionId}
                  environmentId={environmentId}
                  manifest={activeRevision.uiManifest}
                  inlineHtmlByVariantId={activeRevision.uiVariantHtmlById}
                  collabTool={collabTool}
                  collabPins={overlayPins}
                  pendingCollabPin={pendingOverlayPin}
                  onCollabPinDrop={({ variantId, xPct, yPct, widthPct, heightPct }) => {
                    setPendingPin({
                      revisionId: activeRevision.revisionId,
                      target: {
                        kind: "ui-point",
                        variantId,
                        xPct,
                        yPct,
                        ...(typeof widthPct === "number" ? { widthPct } : {}),
                        ...(typeof heightPct === "number" ? { heightPct } : {}),
                      },
                    });
                  }}
                  onCollabPinSelect={(pinId) => {
                    setActivePinId(pinId);
                    setPinsExpanded(true);
                    window.requestAnimationFrame(() => {
                      document
                        .getElementById(`collab-pin-${pinId}`)
                        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                    });
                  }}
                  toolbarLeftExtra={
                    <div className="inline-flex items-center rounded-md bg-muted/70 p-0.5">
                      <StudioTooltip text={gt`Scroll and click inside the UI preview (V)`}>
                        <button
                          type="button"
                          onClick={() => setCollabTool("interact")}
                          className={
                            collabTool === "interact"
                              ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                              : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          <MousePointer2Icon className="size-3" />
                          <T>Interact</T>
                          <span className="font-mono text-3xs opacity-50">V</span>
                        </button>
                      </StudioTooltip>
                      <StudioTooltip text={gt`Click anywhere on the preview to drop a pin (C)`}>
                        <button
                          type="button"
                          onClick={() => setCollabTool((t) => (t === "pin" ? "interact" : "pin"))}
                          className={
                            collabTool === "pin"
                              ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                              : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          <MapPinIcon className="size-3" />
                          <T>Pin</T>
                          <span className="font-mono text-3xs opacity-50">C</span>
                        </button>
                      </StudioTooltip>
                      <StudioTooltip text={gt`Drag a box over a UI region to comment on it (R)`}>
                        <button
                          type="button"
                          onClick={() => setCollabTool((t) => (t === "area" ? "interact" : "area"))}
                          className={
                            collabTool === "area"
                              ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs"
                              : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground hover:text-foreground"
                          }
                        >
                          <BoxSelectIcon className="size-3" />
                          <T>Area</T>
                          <span className="font-mono text-3xs opacity-50">R</span>
                        </button>
                      </StudioTooltip>
                    </div>
                  }
                  headerExtra={
                    <>
                      {activeRevisionPins.some((p) => p.status === "resolved") ? (
                        <StudioTooltip text={gt`Toggle between open pins and all pins`}>
                          <Button
                            size="xs"
                            variant={showResolvedPins ? "secondary" : "ghost"}
                            onClick={() => setShowResolvedPins((v) => !v)}
                          >
                            {showResolvedPins ? <T>All pins</T> : <T>Open only</T>}
                          </Button>
                        </StudioTooltip>
                      ) : null}
                      <StudioTooltip text={gt`Show or hide pin markers on the preview (H)`}>
                        <Button
                          size="xs"
                          variant="ghost"
                          aria-label={showPins ? gt`Hide pins` : gt`Show pins`}
                          onClick={() => setShowPins((v) => !v)}
                        >
                          {showPins ? (
                            <EyeIcon className="size-3.5" />
                          ) : (
                            <EyeOffIcon className="size-3.5 text-muted-foreground" />
                          )}
                        </Button>
                      </StudioTooltip>
                    </>
                  }
                  mode="panel"
                />
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                  <T>Revision payload unavailable.</T>
                </div>
              )}

              {/* Spatial Pin / Area Composer Popover */}
              {activePendingPinTarget ? (
                <div
                  onContextMenu={(event) => event.stopPropagation()}
                  className="absolute right-3 bottom-3 left-3 z-30 space-y-2 rounded-xl border border-border bg-background p-3 shadow-2xl ring-1 ring-border/60 transition-[opacity,transform] duration-150 ease-out starting:scale-95 starting:opacity-0"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                      {activePendingPinTarget.kind === "db-table" ? (
                        <>
                          <DatabaseIcon className="size-3.5 text-info" />
                          <T>New Table Comment</T>
                        </>
                      ) : typeof activePendingPinTarget.widthPct === "number" &&
                        typeof activePendingPinTarget.heightPct === "number" ? (
                        <>
                          <BoxSelectIcon className="size-3.5 text-primary" />
                          <T>New Area Comment</T>
                        </>
                      ) : (
                        <>
                          <MapPinIcon className="size-3.5 text-primary" />
                          <T>New Pin Comment</T>
                        </>
                      )}
                    </span>
                    <span className="font-mono text-2xs text-muted-foreground">
                      {activePendingPinTarget.kind === "db-table"
                        ? activePendingPinTarget.columnName
                          ? `${activePendingPinTarget.tableName}.${activePendingPinTarget.columnName}`
                          : activePendingPinTarget.tableName
                        : typeof activePendingPinTarget.widthPct === "number" &&
                            typeof activePendingPinTarget.heightPct === "number"
                          ? `${Math.round(activePendingPinTarget.xPct)}%, ${Math.round(activePendingPinTarget.yPct)}% · ${Math.round(activePendingPinTarget.widthPct)}×${Math.round(activePendingPinTarget.heightPct)}%`
                          : `${Math.round(activePendingPinTarget.xPct)}%, ${Math.round(activePendingPinTarget.yPct)}%`}
                    </span>
                  </div>
                  <Input
                    size="sm"
                    autoFocus
                    value={pendingPinComment}
                    onChange={(e) => setPendingPinComment(e.target.value)}
                    placeholder={gt`Leave feedback or describe the change...`}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && pendingPinComment.trim()) {
                        void handleCreatePin();
                      }
                    }}
                  />
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setPendingPin(null);
                        setPendingPinComment("");
                        setCollabTool("interact");
                        setDbTool("interact");
                      }}
                    >
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="xs"
                      disabled={submittingPin || !pendingPinComment.trim()}
                      onClick={() => void handleCreatePin()}
                    >
                      <MapPinIcon className="size-3" />
                      {activePendingPinTarget.kind === "ui-point" &&
                      typeof activePendingPinTarget.widthPct === "number" ? (
                        <T>Post Area</T>
                      ) : (
                        <T>Post Pin</T>
                      )}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
            <LayersIcon className="size-6 opacity-50" />
            <p>
              <T>No revisions published to this thread yet.</T>
            </p>
            <p>
              <T>Click "Share to Collab" from any UI Studio or DB Diagram to publish r1.</T>
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
