import type { EnvironmentId } from "@harpia/contracts";
import { T, useGT, useMessages } from "gt-react";
import { FolderIcon, GitBranchIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";

type SourceTab = "git" | "local";

export function AddPluginSourceDialog({
  open,
  sessionId,
  onClose,
  environmentId,
  onAdded,
}: {
  readonly open: boolean;
  readonly sessionId: number;
  readonly onClose: (closedSessionId: number) => void;
  readonly environmentId: EnvironmentId;
  readonly onAdded: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose(sessionId);
      }}
    >
      <DialogPopup className="max-w-lg">
        {open ? (
          <AddPluginSourceForm
            key={sessionId}
            environmentId={environmentId}
            onAdded={onAdded}
            onClose={() => onClose(sessionId)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function AddPluginSourceForm({
  environmentId,
  onAdded,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onAdded: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const addSource = useAtomCommand(serverEnvironment.pluginsAddSource, { reportFailure: false });
  const [tab, setTab] = useState<SourceTab>("git");
  const [gitUrl, setGitUrl] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [customName, setCustomName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- tracks mount lifetime so late RPC responses don't mutate unmounted form state
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async () => {
    if (submitting) return;
    const trimmedTarget = (tab === "git" ? gitUrl : localPath).trim();
    if (!trimmedTarget) {
      setFailure(
        tab === "git" ? gt`Enter a GitHub repository or Git URL.` : gt`Enter a local folder path.`,
      );
      return;
    }

    const trimmedName = customName.trim();
    setSubmitting(true);
    setFailure(null);

    const result = await addSource({
      environmentId,
      input: {
        urlOrPath: trimmedTarget,
        ...(trimmedName ? { name: trimmedName } : {}),
      },
    });

    if (result._tag === "Failure") {
      const errorText = formatEnvironmentQueryError(result.cause, m);
      if (mountedRef.current) {
        setSubmitting(false);
        setFailure(errorText);
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to add plugin source`,
          description: errorText,
        });
      }
      return;
    }

    if (mountedRef.current) {
      setSubmitting(false);
      onClose();
    }
    onAdded();
    toastManager.add({
      type: "success",
      title: gt`Added ${{ source: result.value.name }}`,
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Add plugin or repository</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Add a GitHub repository, Git URL, or local folder containing plugins, marketplaces, or
            skills.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <ToggleGroup
            aria-label={gt`Source type`}
            value={[tab]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "git" || next === "local") {
                setTab(next);
                setFailure(null);
              }
            }}
          >
            <ToggleGroupItem value="git">
              <GitBranchIcon aria-hidden />
              <T>GitHub / Git repo</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="local">
              <FolderIcon aria-hidden />
              <T>Local folder</T>
            </ToggleGroupItem>
          </ToggleGroup>

          {tab === "git" ? (
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>Repository</T>
              </span>
              <Input
                value={gitUrl}
                autoComplete="off"
                spellCheck={false}
                placeholder={gt`owner/repo or https://github.com/owner/repo`}
                aria-invalid={failure !== null && !gitUrl.trim()}
                onChange={(event) => {
                  setGitUrl(event.target.value);
                  if (failure !== null) setFailure(null);
                }}
              />
              <span className="text-xs text-muted-foreground">
                <T>
                  Accepts <code>owner/repo</code>, <code>github:owner/repo</code>, HTTPS, or SSH Git
                  URLs.
                </T>
              </span>
            </label>
          ) : (
            <label className="grid gap-1.5 text-sm">
              <span className="font-medium">
                <T>Folder path</T>
              </span>
              <Input
                value={localPath}
                font="mono"
                autoComplete="off"
                spellCheck={false}
                placeholder={gt`/path/to/repo or ~/repos/pster-plugins`}
                aria-invalid={failure !== null && !localPath.trim()}
                onChange={(event) => {
                  setLocalPath(event.target.value);
                  if (failure !== null) setFailure(null);
                }}
              />
              <span className="text-xs text-muted-foreground">
                <T>Absolute path or path starting with ~ on the selected environment.</T>
              </span>
            </label>
          )}

          <label className="grid gap-1.5 text-sm">
            <span className="font-medium">
              <T>Custom name (optional)</T>
            </span>
            <Input
              value={customName}
              autoComplete="off"
              spellCheck={false}
              placeholder={gt`Derived from repository if left blank`}
              onChange={(event) => setCustomName(event.target.value)}
            />
          </label>

          {failure !== null ? (
            <p role="alert" className="text-sm text-destructive-foreground">
              {failure}
            </p>
          ) : null}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose} disabled={submitting}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form={formId} disabled={submitting} aria-busy={submitting}>
          {submitting ? <T>Adding…</T> : <T>Add source</T>}
        </Button>
      </DialogFooter>
    </>
  );
}
