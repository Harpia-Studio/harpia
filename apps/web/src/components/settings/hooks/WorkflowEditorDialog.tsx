import { useGT } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import { isValidWorkflowFilename } from "./hooksWorkflows.logic";

const STARTER_WORKFLOW = `"""Describe what this reusable workflow automates."""

phase("Step 1")
log("Starting workflow...")
`;

export type WorkflowDialogTarget =
  | { readonly mode: "create" }
  | { readonly mode: "edit"; readonly name: string; readonly content: string | null };

export function WorkflowEditorDialog({
  target,
  sessionId,
  loading,
  saving,
  canEdit,
  onClose,
  onSave,
}: {
  readonly target: WorkflowDialogTarget | null;
  readonly sessionId: number;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly canEdit: boolean;
  readonly onClose: () => void;
  readonly onSave: (name: string, content: string) => void;
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        {target === null ? null : (
          <WorkflowEditorForm
            key={`${sessionId}:${target.mode === "edit" ? (target.content === null ? "loading" : "loaded") : "create"}`}
            target={target}
            loading={loading}
            saving={saving}
            canEdit={canEdit}
            onClose={onClose}
            onSave={onSave}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function WorkflowEditorForm({
  target,
  loading,
  saving,
  canEdit,
  onClose,
  onSave,
}: {
  readonly target: WorkflowDialogTarget;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly canEdit: boolean;
  readonly onClose: () => void;
  readonly onSave: (name: string, content: string) => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const contentId = useId();
  const [name, setName] = useState(target.mode === "edit" ? target.name : "");
  const [content, setContent] = useState(
    target.mode === "edit" ? (target.content ?? "") : STARTER_WORKFLOW,
  );
  const [errorText, setErrorText] = useState<string | null>(null);

  function handleSave() {
    const trimmed = name.trim();
    if (!isValidWorkflowFilename(trimmed)) {
      setErrorText(
        gt`Filename must end with .py and use only letters, digits, dots, hyphens, or underscores.`,
      );
      return;
    }
    setErrorText(null);
    onSave(trimmed, content);
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{target.mode === "edit" ? target.name : gt`New agent workflow`}</DialogTitle>
        <DialogDescription>
          {gt`Reusable Python workflow script stored in ~/.agents/workflows/.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {loading ? (
          <div className="flex items-center justify-center py-10">
            <Spinner />
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={nameId} className="text-xs font-medium text-muted-foreground">
                {gt`Filename (.py)`}
              </label>
              <Input
                id={nameId}
                value={name}
                disabled={target.mode === "edit" || !canEdit}
                onChange={(e) => setName(e.target.value)}
                placeholder="review-3x.py"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={contentId} className="text-xs font-medium text-muted-foreground">
                {gt`Workflow script`}
              </label>
              <Textarea
                id={contentId}
                rows={16}
                disabled={!canEdit}
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </div>
            {errorText ? <p className="text-xs text-destructive">{errorText}</p> : null}
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={saving} onClick={onClose}>
          {gt`Close`}
        </Button>
        {canEdit && !loading ? (
          <Button disabled={saving} onClick={handleSave}>
            {gt`Save workflow`}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}
