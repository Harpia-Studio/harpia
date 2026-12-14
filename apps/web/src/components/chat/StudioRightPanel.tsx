import type { EnvironmentId, StudioArtifactDocument } from "@harpia/contracts";
import type { StudioArtifactReference } from "@harpia/shared/studioArtifact";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { Badge } from "../ui/badge";
import { StudioDbArtifactCard } from "./StudioDbArtifactCard";
import { StudioUiArtifactCard } from "./StudioUiArtifactCard";

function StudioRightPanelContent(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: StudioArtifactReference;
}) {
  const gt = useGT();
  const resource = {
    _tag: "attachment" as const,
    attachmentId: props.artifact.manifestAttachmentId,
    fileName: `${props.artifact.artifactId}.json`,
    mimeType: "application/json",
    disposition: "inline" as const,
  };

  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const assetUrl = useLongLivedAssetUrl(loadedUrl === null ? props.environmentId : null, resource);
  if (loadedUrl === null && assetUrl._tag === "Success") {
    setLoadedUrl(assetUrl.url);
  }

  const [manifest, setManifest] = useState<StudioArtifactDocument | null>(null);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- fetches the signed JSON manifest attachment once over HTTP
  useEffect(() => {
    if (!loadedUrl) return;
    let cancelled = false;
    void fetch(loadedUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<StudioArtifactDocument>;
      })
      .then((data) => {
        if (!cancelled) setManifest(data);
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [loadedUrl]);

  if (error || (loadedUrl === null && assetUrl._tag === "Failure")) {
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

  if (manifest.domain === "ui") {
    return (
      <StudioUiArtifactCard environmentId={props.environmentId} manifest={manifest} mode="panel" />
    );
  }

  return <StudioDbArtifactCard manifest={manifest} mode="panel" />;
}

export function StudioRightPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly artifact: StudioArtifactReference;
}) {
  return (
    <StudioRightPanelContent
      key={props.artifact.manifestAttachmentId}
      environmentId={props.environmentId}
      artifact={props.artifact}
    />
  );
}
