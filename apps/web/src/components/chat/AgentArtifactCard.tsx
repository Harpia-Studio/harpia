import { useState } from "react";
import { ChevronRightIcon, FileTextIcon } from "lucide-react";
import { T } from "gt-react";
import type { AgentArtifactCardData } from "@harpia/shared/agentArtifact";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AgentArtifactCard({ artifact }: { readonly artifact: AgentArtifactCardData }) {
  const [previewOpen, setPreviewOpen] = useState(false);
  const hasPreview = Boolean(artifact.contentPreview);
  const isFailed = artifact.state === "failed";

  return (
    <div
      data-agent-artifact-card=""
      data-artifact-state={artifact.state}
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border bg-card font-sans text-sm",
        isFailed ? "border-destructive/50" : "border-border",
      )}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border/70 bg-muted/30 px-3 py-2">
        <FileTextIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0",
            isFailed ? "text-destructive" : "text-warning-foreground",
          )}
        />
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate font-medium text-foreground" />}
          label={artifact.path}
        >
          {artifact.fileName}
        </SharedTooltipTrigger>
        {isFailed ? (
          <span className="ml-auto shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-2xs font-medium text-destructive">
            <T>Failed</T>
          </span>
        ) : artifact.requestFeedback ? (
          <span className="ml-auto shrink-0 rounded-md border border-warning/40 bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-foreground">
            <T>Review requested</T>
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">
            <T>Artifact</T>
          </span>
        )}
      </div>
      <div className="px-3 py-2">
        <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          {artifact.summary}
        </p>
        {isFailed && artifact.errorMessage ? (
          <p className="mt-1.5 font-mono text-xs text-destructive [overflow-wrap:anywhere]">
            {artifact.errorMessage}
          </p>
        ) : null}
        {hasPreview ? (
          <div className="mt-2 border-t border-border/60 pt-1.5">
            <button
              type="button"
              aria-expanded={previewOpen}
              onClick={() => setPreviewOpen((open) => !open)}
              className="flex w-full cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <span>{previewOpen ? <T>Hide preview</T> : <T>Show preview</T>}</span>
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "ml-auto size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                  previewOpen && "rotate-90",
                )}
              />
            </button>
            {previewOpen ? (
              <pre className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/30 p-2 font-mono text-xs text-foreground [overflow-wrap:anywhere]">
                {artifact.contentPreview}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
