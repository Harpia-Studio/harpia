import type { EnvironmentId, PluginsReadSkillResult, SkillInvocationMode } from "@harpia/contracts";
import { T, useGT, useMessages } from "gt-react";
import { FileTextIcon, FolderIcon, GlobeIcon, PencilIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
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
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";

export type SkillDialogTarget =
  | { readonly mode: "add" }
  | {
      readonly mode: "view";
      readonly name: string;
      readonly path?: string | undefined;
      readonly startEditing?: boolean | undefined;
      readonly invocationMode?: SkillInvocationMode | undefined;
      readonly descriptionCharCount?: number | undefined;
    };

type AddSkillTab = "create" | "local" | "github";

export function SkillDialog({
  target,
  sessionId,
  environmentId,
  canManage,
  onClose,
  onChanged,
}: {
  readonly target: SkillDialogTarget | null;
  readonly sessionId: number;
  readonly environmentId: EnvironmentId;
  readonly canManage: boolean;
  readonly onClose: (closedSessionId: number) => void;
  readonly onChanged: () => void;
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) onClose(sessionId);
      }}
    >
      <DialogPopup className="max-w-2xl">
        {target === null ? null : target.mode === "add" ? (
          <AddSkillForm
            key={sessionId}
            environmentId={environmentId}
            onChanged={onChanged}
            onClose={() => onClose(sessionId)}
          />
        ) : (
          <ViewEditSkillForm
            key={sessionId}
            environmentId={environmentId}
            name={target.name}
            path={target.path}
            startEditing={target.startEditing ?? false}
            invocationMode={target.invocationMode}
            descriptionCharCount={target.descriptionCharCount}
            canManage={canManage}
            onChanged={onChanged}
            onClose={() => onClose(sessionId)}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function AddSkillForm({
  environmentId,
  onChanged,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const addSkill = useAtomCommand(serverEnvironment.pluginsAddSkill, { reportFailure: false });
  const [tab, setTab] = useState<AddSkillTab>("create");
  const [createName, setCreateName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [localCustomName, setLocalCustomName] = useState("");
  const [githubUrl, setGithubUrl] = useState("");
  const [githubCustomName, setGithubCustomName] = useState("");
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
    const trimmedCreateName = createName.trim();
    const trimmedDescription = description.trim();
    const trimmedLocalPath = localPath.trim();
    const trimmedLocalName = localCustomName.trim();
    const trimmedGithubUrl = githubUrl.trim();
    const trimmedGithubName = githubCustomName.trim();

    if (tab === "create" && !trimmedCreateName) {
      setFailure(gt`Enter a skill name.`);
      return;
    }
    if (tab === "local" && !trimmedLocalPath) {
      setFailure(gt`Enter a local folder path containing SKILL.md.`);
      return;
    }
    if (tab === "github" && !trimmedGithubUrl) {
      setFailure(gt`Enter a GitHub URL pointing to SKILL.md.`);
      return;
    }

    setSubmitting(true);
    setFailure(null);

    const input =
      tab === "create"
        ? {
            mode: "create" as const,
            name: trimmedCreateName,
            ...(trimmedDescription ? { description: trimmedDescription } : {}),
            content,
          }
        : tab === "local"
          ? {
              mode: "local" as const,
              localPath: trimmedLocalPath,
              ...(trimmedLocalName ? { name: trimmedLocalName } : {}),
            }
          : {
              mode: "github" as const,
              githubUrl: trimmedGithubUrl,
              ...(trimmedGithubName ? { name: trimmedGithubName } : {}),
            };

    const result = await addSkill({ environmentId, input });

    if (result._tag === "Failure") {
      const errorText = formatEnvironmentQueryError(result.cause, m);
      if (mountedRef.current) {
        setSubmitting(false);
        setFailure(errorText);
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to add skill`,
          description: errorText,
        });
      }
      return;
    }

    if (mountedRef.current) {
      setSubmitting(false);
      onClose();
    }
    onChanged();
    toastManager.add({
      type: "success",
      title: gt`Added skill ${{ skill: result.value.name }}`,
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Add skill</T>
        </DialogTitle>
        <DialogDescription>
          <T>Create a new SKILL.md or import one from a local folder or GitHub URL.</T>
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
            aria-label={gt`Skill source`}
            value={[tab]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "create" || next === "local" || next === "github") {
                setTab(next);
                setFailure(null);
              }
            }}
          >
            <ToggleGroupItem value="create">
              <FileTextIcon aria-hidden />
              <T>Create new</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="local">
              <FolderIcon aria-hidden />
              <T>Local folder</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="github">
              <GlobeIcon aria-hidden />
              <T>GitHub URL</T>
            </ToggleGroupItem>
          </ToggleGroup>

          {tab === "create" ? (
            <>
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Name</T>
                </span>
                <Input
                  value={createName}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`my-custom-skill`}
                  aria-invalid={failure !== null && !createName.trim()}
                  onChange={(event) => {
                    setCreateName(event.target.value);
                    if (failure !== null) setFailure(null);
                  }}
                />
              </label>

              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Description</T>
                </span>
                <Input
                  value={description}
                  autoComplete="off"
                  placeholder={gt`When agents should load and apply this skill`}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>

              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Instructions</T>
                </span>
                <div className="font-mono">
                  <Textarea
                    value={content}
                    rows={10}
                    spellCheck={false}
                    placeholder={gt`# Skill instructions\n\nDescribe the workflow, constraints, and examples...`}
                    onChange={(event) => setContent(event.target.value)}
                  />
                </div>
              </label>
            </>
          ) : null}

          {tab === "local" ? (
            <>
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Folder path</T>
                </span>
                <Input
                  value={localPath}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`/path/to/skill-folder or ~/skills/my-skill`}
                  aria-invalid={failure !== null && !localPath.trim()}
                  onChange={(event) => {
                    setLocalPath(event.target.value);
                    if (failure !== null) setFailure(null);
                  }}
                />
                <span className="text-xs text-muted-foreground">
                  <T>
                    Path to a folder containing <code>SKILL.md</code> on the selected environment.
                  </T>
                </span>
              </label>

              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Custom name (optional)</T>
                </span>
                <Input
                  value={localCustomName}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`Derived from folder name if left blank`}
                  onChange={(event) => setLocalCustomName(event.target.value)}
                />
              </label>
            </>
          ) : null}

          {tab === "github" ? (
            <>
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>GitHub URL</T>
                </span>
                <Input
                  value={githubUrl}
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md`}
                  aria-invalid={failure !== null && !githubUrl.trim()}
                  onChange={(event) => {
                    setGithubUrl(event.target.value);
                    if (failure !== null) setFailure(null);
                  }}
                />
                <span className="text-xs text-muted-foreground">
                  <T>
                    GitHub blob or raw URL pointing to a <code>SKILL.md</code> file.
                  </T>
                </span>
              </label>

              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">
                  <T>Custom name (optional)</T>
                </span>
                <Input
                  value={githubCustomName}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={gt`Derived from frontmatter or URL if left blank`}
                  onChange={(event) => setGithubCustomName(event.target.value)}
                />
              </label>
            </>
          ) : null}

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
          {submitting ? <T>Adding…</T> : <T>Add skill</T>}
        </Button>
      </DialogFooter>
    </>
  );
}

function ViewEditSkillForm({
  environmentId,
  name,
  path,
  startEditing,
  invocationMode,
  descriptionCharCount,
  canManage,
  onChanged,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly path?: string | undefined;
  readonly startEditing: boolean;
  readonly invocationMode?: SkillInvocationMode | undefined;
  readonly descriptionCharCount?: number | undefined;
  readonly canManage: boolean;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const [reloadNonce, setReloadNonce] = useState(0);
  return (
    <ViewEditSkillLoader
      key={reloadNonce}
      environmentId={environmentId}
      name={name}
      path={path}
      startEditing={startEditing}
      invocationMode={invocationMode}
      descriptionCharCount={descriptionCharCount}
      canManage={canManage}
      onRetry={() => setReloadNonce((current) => current + 1)}
      onChanged={onChanged}
      onClose={onClose}
    />
  );
}

function ViewEditSkillLoader({
  environmentId,
  name,
  path,
  startEditing,
  invocationMode,
  descriptionCharCount,
  canManage,
  onRetry,
  onChanged,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly path?: string | undefined;
  readonly startEditing: boolean;
  readonly invocationMode?: SkillInvocationMode | undefined;
  readonly descriptionCharCount?: number | undefined;
  readonly canManage: boolean;
  readonly onRetry: () => void;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const readSkill = useAtomCommand(serverEnvironment.pluginsReadSkill, { reportFailure: false });
  const updateSkill = useAtomCommand(serverEnvironment.pluginsUpdateSkill, {
    reportFailure: false,
  });

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<PluginsReadSkillResult | null>(null);
  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const loadedRef = useRef(false);
  const mountedRef = useRef(true);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- tracks mount lifetime so late RPC responses don't mutate unmounted form state
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- loads SKILL.md content from the server RPC once when this view mounts
  useEffect(() => {
    if (loadedRef.current) return;
    let cancelled = false;

    void readSkill({
      environmentId,
      input: { name, ...(path ? { path } : {}) },
    }).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (result._tag === "Failure") {
        setLoadError(formatEnvironmentQueryError(result.cause, m));
        return;
      }
      loadedRef.current = true;
      setLoaded(result.value);
      setDraftContent(result.value.content);
      setEditing(startEditing && result.value.editable && canManage);
    });

    return () => {
      cancelled = true;
    };
  }, [canManage, environmentId, m, name, path, readSkill, startEditing]);

  const save = async () => {
    if (saving || !loaded || !loaded.editable) return;
    setSaving(true);
    setSaveError(null);

    const result = await updateSkill({
      environmentId,
      input: {
        name: loaded.name,
        content: draftContent,
      },
    });

    if (result._tag === "Failure") {
      const errorText = formatEnvironmentQueryError(result.cause, m);
      if (mountedRef.current) {
        setSaving(false);
        setSaveError(errorText);
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save ${{ skill: loaded.name }}`,
          description: errorText,
        });
      }
      return;
    }

    const nextName = result.value.name;
    if (mountedRef.current) {
      setSaving(false);
      setLoaded({ ...loaded, name: nextName, content: draftContent });
      setEditing(false);
    }
    onChanged();
    toastManager.add({
      type: "success",
      title: gt`Saved ${{ skill: nextName }}`,
    });
  };

  return (
    <>
      <DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <DialogTitle>{loaded?.name ?? name}</DialogTitle>
          {loaded ? (
            <Badge size="sm" variant={loaded.editable ? "secondary" : "outline"}>
              {loaded.editable ? <T>Editable</T> : <T>Read-only</T>}
            </Badge>
          ) : null}
          {invocationMode !== undefined ? (
            <Badge size="sm" variant={invocationMode === "auto" ? "secondary" : "outline"}>
              {invocationMode === "auto"
                ? gt({ context: "skill invocation mode, model invokes automatically" })`Auto`
                : invocationMode === "slash_only"
                  ? gt({ context: "skill invocation mode, manual slash command only" })`Slash only`
                  : gt({ context: "skill invocation mode, disabled" })`Off`}
            </Badge>
          ) : null}
          {descriptionCharCount !== undefined ? (
            <Badge size="sm" variant="outline">
              {gt`${{ count: descriptionCharCount }} chars`}
            </Badge>
          ) : null}
        </div>
        <DialogDescription>
          <span className="break-all font-mono text-xs">{loaded?.path ?? path ?? ""}</span>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {loading ? (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Spinner size="sm" tone="muted" />
            <T>Loading SKILL.md…</T>
          </div>
        ) : loadError !== null ? (
          <div className="grid gap-3 py-2">
            <p role="alert" className="text-sm text-destructive-foreground">
              {loadError}
            </p>
            <div>
              <Button size="sm" variant="outline" onClick={onRetry}>
                <T>Retry</T>
              </Button>
            </div>
          </div>
        ) : loaded !== null && editing ? (
          <form
            id={formId}
            className="grid gap-3"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="font-mono">
              <Textarea
                value={draftContent}
                rows={16}
                spellCheck={false}
                aria-label={gt`SKILL.md content`}
                onChange={(event) => {
                  setDraftContent(event.target.value);
                  if (saveError !== null) setSaveError(null);
                }}
              />
            </div>
            {saveError !== null ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {saveError}
              </p>
            ) : null}
          </form>
        ) : loaded !== null ? (
          <pre className="max-h-112 overflow-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
            {loaded.content}
          </pre>
        ) : null}
      </DialogPanel>
      <DialogFooter variant="bare">
        {editing ? (
          <>
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => {
                setDraftContent(loaded?.content ?? "");
                setSaveError(null);
                setEditing(false);
              }}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" form={formId} disabled={saving} aria-busy={saving}>
              {saving ? <T>Saving…</T> : <T>Save</T>}
            </Button>
          </>
        ) : (
          <>
            <Button variant="outline" onClick={onClose}>
              <T>Close</T>
            </Button>
            {loaded?.editable && canManage ? (
              <Button
                onClick={() => {
                  setDraftContent(loaded.content);
                  setSaveError(null);
                  setEditing(true);
                }}
              >
                <PencilIcon aria-hidden />
                <T>Edit</T>
              </Button>
            ) : null}
          </>
        )}
      </DialogFooter>
    </>
  );
}
