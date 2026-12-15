import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@harpia/client-runtime/environment";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, BotIcon, CheckIcon, CopyIcon, SendIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { CollabWorkspace } from "../components/collab/CollabWorkspace";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Dialog, DialogClose, DialogPopup } from "../components/ui/dialog";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { usePrimaryEnvironment } from "../state/environments";
import { environmentThreadShells } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";

function CollabRoute() {
  const gt = useGT();
  const navigate = useNavigate();
  const environment = usePrimaryEnvironment();
  const [handoffPrompt, setHandoffPrompt] = useState<string | null>(null);
  const [selectedAgentThreadId, setSelectedAgentThreadId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (!environment) return null;

  return (
    <CollabRouteInner
      environmentId={environment.environmentId}
      handoffPrompt={handoffPrompt}
      setHandoffPrompt={setHandoffPrompt}
      selectedAgentThreadId={selectedAgentThreadId}
      setSelectedAgentThreadId={setSelectedAgentThreadId}
      copied={copied}
      setCopied={setCopied}
      onOpenSettings={() => void navigate({ to: "/settings/collab" })}
      onNavigateToThread={(threadRef) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        })
      }
      gt={gt}
    />
  );
}

function CollabRouteInner(props: {
  readonly environmentId: NonNullable<ReturnType<typeof usePrimaryEnvironment>>["environmentId"];
  readonly handoffPrompt: string | null;
  readonly setHandoffPrompt: (next: string | null) => void;
  readonly selectedAgentThreadId: string | null;
  readonly setSelectedAgentThreadId: (next: string | null) => void;
  readonly copied: boolean;
  readonly setCopied: (next: boolean) => void;
  readonly onOpenSettings: () => void;
  readonly onNavigateToThread: (threadRef: ReturnType<typeof scopeThreadRef>) => void;
  readonly gt: ReturnType<typeof useGT>;
}) {
  const {
    environmentId,
    handoffPrompt,
    setHandoffPrompt,
    selectedAgentThreadId,
    setSelectedAgentThreadId,
    copied,
    setCopied,
    onOpenSettings,
    onNavigateToThread,
    gt,
  } = props;

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears clipboard confirmation timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const agentThreads = useAtomValue(environmentThreadShells.environmentThreadsAtom(environmentId));
  const recentThreads = [...agentThreads]
    .filter((t) => !t.deletedAt && !t.archivedAt)
    .toSorted((a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt))
    .slice(0, 12);

  const targetThread =
    recentThreads.find((t) => t.id === selectedAgentThreadId) ?? recentThreads[0] ?? null;

  const injectIntoThreadDraft = (mode: "stay" | "open") => {
    const text = handoffPrompt?.trim();
    if (!text || !targetThread) return;
    const threadRef = scopeThreadRef(environmentId, targetThread.id);
    const store = useComposerDraftStore.getState();
    const existing = store.getComposerDraft(threadRef)?.prompt?.trim() ?? "";
    const merged = existing ? `${existing}\n\n${text}` : text;
    store.setPrompt(threadRef, merged);
    setHandoffPrompt(null);
    if (mode === "open") {
      onNavigateToThread(threadRef);
    } else {
      toastManager.add({
        type: "success",
        title: gt`Queued in "${targetThread.title}"`,
        description: gt`Prompt added to the agent composer draft. Switch to Agents whenever you're ready.`,
      });
    }
  };

  const handleCopyFallback = () => {
    if (!handoffPrompt) return;
    if (!navigator.clipboard?.writeText) {
      toastManager.add({
        type: "error",
        title: gt`Clipboard unavailable`,
        description: gt`Select and copy the prompt text manually.`,
      });
      return;
    }
    void navigator.clipboard
      .writeText(handoffPrompt)
      .then(() => {
        setCopied(true);
        toastManager.add({
          type: "success",
          title: gt`Copied to clipboard`,
        });
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1600);
      })
      .catch(() => {
        toastManager.add({
          type: "error",
          title: gt`Failed to copy to clipboard`,
          description: gt`Select and copy the prompt text manually.`,
        });
      });
  };

  return (
    <>
      <CollabWorkspace
        environmentId={environmentId}
        onOpenSettings={onOpenSettings}
        onForkPinToAgentChat={(prompt) => {
          setCopied(false);
          setHandoffPrompt(prompt);
        }}
      />

      <Dialog
        open={handoffPrompt !== null}
        onOpenChange={(open) => {
          if (!open) {
            if (copyTimerRef.current !== null) {
              clearTimeout(copyTimerRef.current);
              copyTimerRef.current = null;
            }
            setCopied(false);
            setHandoffPrompt(null);
          }
        }}
      >
        <DialogPopup showCloseButton={false} className="w-full max-w-xl overflow-hidden">
          <div className="flex flex-col bg-background text-foreground">
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="flex items-center gap-2">
                <BotIcon className="size-4 text-primary" />
                <span className="text-sm font-semibold">
                  <T>Send to Agent</T>
                </span>
                <Badge variant="secondary" size="sm">
                  <T>Seamless Draft</T>
                </Badge>
              </div>
              <DialogClose
                render={
                  <Button size="xs" variant="ghost" aria-label={gt`Close`}>
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            </div>

            <div className="space-y-3 p-4">
              <div className="space-y-1.5">
                <p className="text-2xs font-medium text-muted-foreground">
                  <T>Target Agent Thread</T>
                </p>
                {recentThreads.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    <T>No active agent threads yet. Copy the prompt to start a new chat.</T>
                  </p>
                ) : (
                  <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                    {recentThreads.map((t) => {
                      const active = t.id === targetThread?.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setSelectedAgentThreadId(t.id)}
                          className={
                            active
                              ? "inline-flex max-w-56 items-center gap-1.5 truncate rounded-md bg-primary/15 px-2.5 py-1 text-xs font-medium text-foreground ring-1 ring-primary/50"
                              : "inline-flex max-w-56 items-center gap-1.5 truncate rounded-md border border-border/70 bg-card/50 px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                          }
                        >
                          <span className="truncate">{t.title}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <p className="text-2xs font-medium text-muted-foreground">
                  <T>Prompt (editable before sending)</T>
                </p>
                <Textarea
                  rows={7}
                  value={handoffPrompt ?? ""}
                  onChange={(e) => setHandoffPrompt(e.target.value)}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Button size="xs" variant="ghost" onClick={handleCopyFallback}>
                  {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                  {copied ? gt`Copied` : gt`Copy`}
                </Button>

                <div className="flex items-center gap-2">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!targetThread || !handoffPrompt?.trim()}
                    onClick={() => injectIntoThreadDraft("open")}
                  >
                    <ArrowUpRightIcon className="size-3.5" />
                    <T>Open in Agent</T>
                  </Button>
                  <Button
                    size="xs"
                    disabled={!targetThread || !handoffPrompt?.trim()}
                    onClick={() => injectIntoThreadDraft("stay")}
                  >
                    <SendIcon className="size-3.5" />
                    <T>Queue in Draft (Stay here)</T>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export const Route = createFileRoute("/_chat/collab")({
  component: CollabRoute,
});
