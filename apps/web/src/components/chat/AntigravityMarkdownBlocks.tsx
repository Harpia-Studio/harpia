import type { AssetResource, EnvironmentId, ThreadId } from "@harpia/contracts";
import {
  normalizeAgentEmbedSrc,
  parseAntigravityCustomizationHref,
  parseAntigravitySidecarHref,
} from "@harpia/shared/markdownHast";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CopyIcon,
  FileCode2Icon,
  FolderCogIcon,
  PuzzleIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const DEFAULT_EMBED_HEIGHT = 360;
const MIN_EMBED_HEIGHT = 180;
const MAX_EMBED_HEIGHT = 900;
const COPY_FEEDBACK_MS = 1_800;

function parseEmbedHeight(value: string | number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(MAX_EMBED_HEIGHT, Math.max(MIN_EMBED_HEIGHT, Math.round(value)));
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) {
      return Math.min(MAX_EMBED_HEIGHT, Math.max(MIN_EMBED_HEIGHT, parsed));
    }
  }
  return DEFAULT_EMBED_HEIGHT;
}

function fileNameFromPath(path: string): string {
  const segments = path.split("/").filter(Boolean);
  return segments.at(-1) ?? path;
}

function isWorkspaceRelativePath(path: string): boolean {
  return !path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path);
}

export interface AgentEmbedBlockProps {
  readonly src?: string | undefined;
  readonly title?: string | undefined;
  readonly height?: string | number | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly interactive?: boolean | undefined;
}

function AgentEmbedFrame(props: {
  readonly path: string;
  readonly displayTitle: string;
  readonly frameHeight: number;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const resource: AssetResource = {
    _tag: "workspace-file",
    threadId: props.threadId,
    path: props.path,
  };

  const assetUrl = useLongLivedAssetUrl(
    expanded && loadedUrl === null ? props.environmentId : null,
    resource,
  );
  if (expanded && loadedUrl === null && assetUrl._tag === "Success") {
    setLoadedUrl(assetUrl.url);
  }
  const failed = expanded && loadedUrl === null && assetUrl._tag === "Failure";

  return (
    <div
      data-slot="agent-embed"
      className="my-2.5 overflow-hidden rounded-lg border border-border/80 bg-card/60"
    >
      <div className="flex items-center justify-between gap-2 border-border/60 border-b bg-muted/40 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <FileCode2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground text-xs">{props.displayTitle}</span>
        </div>
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          aria-expanded={expanded}
          aria-label={expanded ? gt`Collapse preview` : gt`Expand preview`}
          onClick={() => {
            if (expanded) {
              setExpanded(false);
              setLoadedUrl(null);
            } else {
              setExpanded(true);
            }
          }}
        >
          {expanded ? (
            <>
              <ChevronDownIcon aria-hidden />
              <T>Collapse</T>
            </>
          ) : (
            <>
              <ChevronRightIcon aria-hidden />
              <T>Expand</T>
            </>
          )}
        </Button>
      </div>
      {expanded ? (
        loadedUrl !== null ? (
          <iframe
            src={loadedUrl}
            title={props.displayTitle}
            sandbox="allow-scripts allow-forms"
            className="block w-full border-0 bg-background"
            style={{ height: props.frameHeight }}
          />
        ) : failed ? (
          <div className="flex items-center justify-center px-3 py-6 text-muted-foreground text-xs">
            <T>
              Unable to load <Var>{props.displayTitle}</Var>
            </T>
          </div>
        ) : (
          <div className="flex items-center justify-center px-3 py-6 text-muted-foreground text-xs">
            <T>Loading preview…</T>
          </div>
        )
      ) : null}
    </div>
  );
}

export function AgentEmbedBlock(props: AgentEmbedBlockProps) {
  const gt = useGT();
  const normalized = props.src ? normalizeAgentEmbedSrc(props.src) : null;
  const frameHeight = parseEmbedHeight(props.height);
  const defaultTitle = gt`Embedded preview`;

  if (
    props.interactive !== false &&
    normalized?.kind === "local-html" &&
    isWorkspaceRelativePath(normalized.path) &&
    props.threadId &&
    props.environmentId
  ) {
    const displayTitle = props.title?.trim() || fileNameFromPath(normalized.path) || defaultTitle;
    return (
      <AgentEmbedFrame
        key={`${props.environmentId}:${props.threadId}:${normalized.path}`}
        path={normalized.path}
        displayTitle={displayTitle}
        frameHeight={frameHeight}
        threadId={props.threadId}
        environmentId={props.environmentId}
      />
    );
  }

  const fallbackPath =
    normalized?.kind === "local-html"
      ? normalized.path
      : normalized?.kind === "unsupported"
        ? normalized.raw
        : null;
  const displayTitle =
    props.title?.trim() || (fallbackPath ? fileNameFromPath(fallbackPath) : defaultTitle);

  return (
    <div
      data-slot="agent-embed-fallback"
      className="my-2.5 flex items-start gap-2.5 rounded-lg border border-border/80 bg-card/60 px-3.5 py-2.5"
    >
      <FileCode2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="truncate font-medium text-foreground text-xs">{displayTitle}</div>
        {fallbackPath ? (
          <div className="truncate font-mono text-2xs text-muted-foreground">{fallbackPath}</div>
        ) : (
          <div className="text-muted-foreground text-xs">
            <T>Preview unavailable for this embed source.</T>
          </div>
        )}
      </div>
    </div>
  );
}

export interface PluginCardBlockProps {
  readonly catalogId?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly status?: string | undefined;
}

export function PluginCardBlock(props: PluginCardBlockProps) {
  const gt = useGT();
  const catalogId = props.catalogId?.trim() || "";
  const name = props.name?.trim() || "";
  const description = props.description?.trim() || "";
  const status = props.status?.trim() || "";
  const displayTitle = name || catalogId || gt`Antigravity Plugin`;

  return (
    <div
      data-slot="plugin-card"
      className="my-2.5 flex items-start gap-3 rounded-lg border border-border/80 bg-card/60 px-3.5 py-3"
    >
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/60 text-muted-foreground">
        <PuzzleIcon aria-hidden className="size-4" />
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground text-sm leading-snug">{displayTitle}</span>
          <Badge variant="outline" size="sm">
            <T>Antigravity Plugin</T>
          </Badge>
          {status ? (
            <Badge variant="secondary" size="sm">
              {status}
            </Badge>
          ) : null}
        </div>
        {catalogId ? (
          <div className="truncate">
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {catalogId}
            </code>
          </div>
        ) : null}
        {description ? (
          <p className="m-0 text-muted-foreground text-xs leading-relaxed">{description}</p>
        ) : null}
      </div>
    </div>
  );
}

export interface AntigravitySchemeLinkProps {
  readonly href: string;
  readonly children?: ReactNode;
}

function CustomizationSchemeChip(props: { readonly path: string; readonly children?: ReactNode }) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- clears the copy confirmation timer if the chip unmounts early
  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleCopy = () => {
    void writeTextToClipboard(props.path)
      .then((didCopy) => {
        if (!didCopy) return;
        setCopied(true);
        if (resetTimerRef.current !== null) {
          clearTimeout(resetTimerRef.current);
        }
        resetTimerRef.current = setTimeout(() => {
          setCopied(false);
          resetTimerRef.current = null;
        }, COPY_FEEDBACK_MS);
      })
      .catch(() => {});
  };

  const label = props.children ?? props.path;
  const tooltipLabel = copied
    ? gt`Copied customization path`
    : gt`Copy customization path: ${{ path: props.path }}`;

  return (
    <SharedTooltipTrigger
      label={tooltipLabel}
      render={
        <button
          type="button"
          data-slot="antigravity-customization-link"
          aria-label={gt`Copy customization path: ${{ path: props.path }}`}
          onClick={handleCopy}
          className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 align-baseline font-mono text-foreground text-xs leading-tight transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <FolderCogIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{label}</span>
      {copied ? (
        <CheckIcon aria-hidden className="size-3 shrink-0 text-success-foreground" />
      ) : (
        <CopyIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      )}
    </SharedTooltipTrigger>
  );
}

export function AntigravitySchemeLink(props: AntigravitySchemeLinkProps) {
  const customization = parseAntigravityCustomizationHref(props.href);
  if (customization) {
    return (
      <CustomizationSchemeChip path={customization.path}>{props.children}</CustomizationSchemeChip>
    );
  }

  const sidecar = parseAntigravitySidecarHref(props.href);
  if (sidecar) {
    const isDashboard = sidecar.target.toLowerCase() === "dashboard";
    const childText = typeof props.children === "string" ? props.children.trim() : "";
    const showDefaultLabel = isDashboard && (!props.children || childText === props.href.trim());

    return (
      <SharedTooltipTrigger
        label={props.href}
        render={
          <span
            data-slot="antigravity-sidecar-link"
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 py-0.5 align-baseline font-medium text-foreground text-xs leading-tight"
          />
        }
      >
        <ClockIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        <span className="truncate">
          {showDefaultLabel ? <T>Antigravity Automations</T> : (props.children ?? sidecar.target)}
        </span>
      </SharedTooltipTrigger>
    );
  }

  return <span>{props.children ?? props.href}</span>;
}
