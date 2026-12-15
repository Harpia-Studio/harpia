import type { EnvironmentId, StudioArtifactDocument, StudioDbManifest } from "@harpia/contracts";
import type { StudioArtifactReference } from "@harpia/shared/studioArtifact";
import { T, useGT } from "gt-react";
import { BotIcon, LayersIcon, MousePointer2Icon, PencilIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { ShareToCollabButton } from "../collab/ShareToCollabButton";
import { StudioTooltip } from "../collab/StudioTooltip";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { StudioDbArtifactCard } from "./StudioDbArtifactCard";
import { StudioUiArtifactCard } from "./StudioUiArtifactCard";

const BLANK_DB_ATTACHMENT_ID = "__blank_db__";
const BLANK_UI_ATTACHMENT_ID = "__blank_ui__";

function createBlankDbManifest(artifact: StudioArtifactReference): StudioDbManifest {
  return {
    schemaVersion: 1,
    domain: "db",
    artifactId: artifact.artifactId,
    title: artifact.title,
    revision: 1,
    createdAt: new Date().toISOString(),
    sourceFormat: "sql",
    beforeRef: null,
    afterRef: null,
    schema: {
      format: "sql",
      sourceLabel: "sql",
      tables: [],
      warnings: [],
    },
    diff: null,
  };
}

function BlankUiStudioCanvas(props: {
  readonly title: string;
  readonly onSendMessage?: ((text: string) => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const [brief, setBrief] = useState("");
  const [sending, setSending] = useState(false);

  const handleGenerate = () => {
    const trimmed = brief.trim();
    if (!trimmed || !props.onSendMessage || sending) return;
    setSending(true);
    const prompt = `Design an interactive UI Studio prototype using studio_ui_render for: ${trimmed}`;
    void props
      .onSendMessage(prompt)
      .then(() => {
        setBrief("");
        toastManager.add({
          type: "success",
          title: gt`Design request sent to AI`,
          description: gt`The agent will render the UI Studio preview in this session.`,
        });
      })
      .catch((cause) => {
        toastManager.add({
          type: "error",
          title: gt`Failed to send design request`,
          description: cause instanceof Error ? cause.message : String(cause),
        });
      })
      .finally(() => {
        setSending(false);
      });
  };

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center bg-background p-6">
      <div className="w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-5 shadow-sm">
        <div className="flex items-center gap-2">
          <LayersIcon className="size-4 text-warning" />
          <h3 className="text-sm font-semibold text-foreground">{props.title}</h3>
          <Badge variant="outline" size="sm">
            <T>Blank Canvas</T>
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            Describe the screen, flow, or component you want to design and the active AI agent will
            build an interactive UI Studio preview right here.
          </T>
        </p>
        <textarea
          value={brief}
          onChange={(e) => setBrief(e.currentTarget.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              handleGenerate();
            }
          }}
          rows={4}
          placeholder={gt`e.g. Mobile checkout sheet with Apple Pay, saved cards, promo code, and error state...`}
          className="w-full resize-none rounded-lg border border-border bg-background p-2.5 text-xs text-foreground outline-none focus:border-primary/60"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-3xs text-muted-foreground">
            <T>Ctrl+Enter to send</T>
          </span>
          <Button
            size="xs"
            disabled={!brief.trim() || !props.onSendMessage || sending}
            onClick={handleGenerate}
          >
            <BotIcon className="size-3.5" />
            <T>Generate with AI</T>
          </Button>
        </div>
      </div>
    </div>
  );
}

function StudioRightPanelContent(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: StudioArtifactReference;
  readonly onSendMessage?: ((text: string) => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const isBlankDb = props.artifact.manifestAttachmentId === BLANK_DB_ATTACHMENT_ID;
  const isBlankUi = props.artifact.manifestAttachmentId === BLANK_UI_ATTACHMENT_ID;
  const isBlank = isBlankDb || isBlankUi;

  const resource = {
    _tag: "attachment" as const,
    attachmentId: props.artifact.manifestAttachmentId,
    fileName: `${props.artifact.artifactId}.json`,
    mimeType: "application/json",
    disposition: "inline" as const,
  };

  const [fetchedUrlFor, setFetchedUrlFor] = useState<{
    readonly attachmentId: string;
    readonly url: string;
  } | null>(null);
  const needsUrl = !isBlank && fetchedUrlFor?.attachmentId !== props.artifact.manifestAttachmentId;
  const assetUrl = useLongLivedAssetUrl(needsUrl ? props.environmentId : null, resource);
  if (needsUrl && assetUrl._tag === "Success") {
    setFetchedUrlFor({
      attachmentId: props.artifact.manifestAttachmentId,
      url: assetUrl.url,
    });
  }
  const activeUrl =
    !isBlank && fetchedUrlFor?.attachmentId === props.artifact.manifestAttachmentId
      ? fetchedUrlFor.url
      : null;

  const [manifest, setManifest] = useState<StudioArtifactDocument | null>(() =>
    isBlankDb ? createBlankDbManifest(props.artifact) : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [dbTool, setDbTool] = useState<"interact" | "edit">(isBlankDb ? "edit" : "interact");
  const lastLoadedAttachmentRef = useRef<string | null>(isBlankDb ? BLANK_DB_ATTACHMENT_ID : null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- fetches updated JSON manifest in background while keeping previous manifest mounted (zero flicker)
  useEffect(() => {
    if (isBlankDb) {
      if (lastLoadedAttachmentRef.current !== BLANK_DB_ATTACHMENT_ID) {
        lastLoadedAttachmentRef.current = BLANK_DB_ATTACHMENT_ID;
        setManifest(createBlankDbManifest(props.artifact));
        setError(null);
        setIsUpdating(false);
      }
      return;
    }
    if (isBlankUi || !activeUrl) return;
    if (lastLoadedAttachmentRef.current === props.artifact.manifestAttachmentId) return;
    let cancelled = false;
    setIsUpdating(true);
    void fetch(activeUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<StudioArtifactDocument>;
      })
      .then((data) => {
        if (cancelled) return;
        lastLoadedAttachmentRef.current = props.artifact.manifestAttachmentId;
        setManifest(data);
        setError(null);
        setIsUpdating(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setIsUpdating(false);
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [isBlankDb, isBlankUi, activeUrl, props.artifact]);

  if (isBlankUi) {
    return <BlankUiStudioCanvas title={props.artifact.title} onSendMessage={props.onSendMessage} />;
  }

  if ((error || (!isBlank && activeUrl === null && assetUrl._tag === "Failure")) && !manifest) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <Badge variant="outline">
          {props.artifact.domain === "db" ? gt`DB Schema` : gt`UI Studio`}
        </Badge>
        <p className="font-medium text-foreground">{props.artifact.title}</p>
        <p>{error ?? gt`Unable to load studio artifact.`}</p>
      </div>
    );
  }

  if (!manifest) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <Badge variant="outline">
          {props.artifact.domain === "db" ? gt`DB Schema` : gt`UI Studio`}
        </Badge>
        <p className="font-medium text-foreground">{props.artifact.title}</p>
        <p>
          <T>Loading studio...</T>
        </p>
      </div>
    );
  }

  const shareButton = !isBlank ? (
    <div className="flex items-center gap-1.5">
      {isUpdating ? (
        <Badge variant="outline" size="sm">
          <T>Updating...</T>
        </Badge>
      ) : null}
      <ShareToCollabButton
        environmentId={props.environmentId}
        domain={manifest.domain}
        title={manifest.title}
        manifestAttachmentId={props.artifact.manifestAttachmentId}
      />
    </div>
  ) : null;

  if (manifest.domain === "ui") {
    return (
      <StudioUiArtifactCard
        environmentId={props.environmentId}
        manifest={manifest}
        mode="panel"
        headerExtra={shareButton}
      />
    );
  }

  const handleSendDbChangeToAi = async (prompt: string, nextManifest: StudioDbManifest) => {
    const send = props.onSendMessage;
    if (!send) return;
    const message = [
      "I edited the database schema directly in the DB Studio sidebar for this session.",
      "Review these changes, discuss any trade-offs, and call `studio_db_diagram` if you propose further updates:",
      "",
      prompt,
    ].join("\n");
    try {
      await send(message);
      setManifest(nextManifest);
      toastManager.add({
        type: "success",
        title: gt`Schema changes sent to AI`,
        description: gt`The active agent received your ERD/SQL diff and will respond in chat.`,
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: gt`Failed to send schema changes`,
        description: cause instanceof Error ? cause.message : String(cause),
      });
      throw cause;
    }
  };

  return (
    <StudioDbArtifactCard
      manifest={manifest}
      mode="panel"
      collabTool={dbTool}
      toolbarLeftExtra={
        <div className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-muted/70 p-0.5">
          <StudioTooltip text={gt`Pan, zoom, and inspect tables and relations`}>
            <button
              type="button"
              onClick={() => setDbTool("interact")}
              className={
                dbTool === "interact"
                  ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-colors duration-100"
                  : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-colors duration-100 hover:text-foreground"
              }
            >
              <MousePointer2Icon className="size-3" />
              <T>Interact</T>
            </button>
          </StudioTooltip>
          <StudioTooltip
            text={gt`Edit tables, columns, and foreign keys directly, then send changes to the AI`}
          >
            <button
              type="button"
              onClick={() => setDbTool("edit")}
              className={
                dbTool === "edit"
                  ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-colors duration-100"
                  : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-colors duration-100 hover:text-foreground"
              }
            >
              <PencilIcon className="size-3" />
              <T>Edit</T>
            </button>
          </StudioTooltip>
        </div>
      }
      headerExtra={shareButton}
      onSendDiffToAgent={props.onSendMessage ? handleSendDbChangeToAi : undefined}
    />
  );
}

export function StudioRightPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: StudioArtifactReference;
  readonly onSendMessage?: ((text: string) => Promise<void>) | undefined;
}) {
  return (
    <StudioRightPanelContent
      environmentId={props.environmentId}
      artifact={props.artifact}
      onSendMessage={props.onSendMessage}
    />
  );
}
