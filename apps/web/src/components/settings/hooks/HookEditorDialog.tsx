import type {
  HookCommandEntry,
  HookHarness,
  HooksWorkflowsUpsertHookInput,
} from "@harpia/contracts";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import {
  COMMON_ANTIGRAVITY_EVENTS,
  COMMON_CLAUDE_EVENTS,
  antigravityEventUsesMatcher,
  isValidAntigravityGroupName,
  isValidEventName,
  parseMultilineArgs,
} from "./hooksWorkflows.logic";

export type HookDialogTarget =
  | { readonly mode: "create"; readonly defaultHarness: HookHarness }
  | { readonly mode: "edit"; readonly entry: HookCommandEntry };

export function HookEditorDialog({
  target,
  sessionId,
  saving,
  onClose,
  onSubmit,
}: {
  readonly target: HookDialogTarget | null;
  readonly sessionId: number;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (
    payload: Omit<HooksWorkflowsUpsertHookInput, "expectedRevision" | "confirmSystem">,
    requiresSystemConfirm: boolean,
  ) => void;
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        {target === null ? null : (
          <HookEditorForm
            key={sessionId}
            target={target}
            saving={saving}
            onClose={onClose}
            onSubmit={onSubmit}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function HookEditorForm({
  target,
  saving,
  onClose,
  onSubmit,
}: {
  readonly target: HookDialogTarget;
  readonly saving: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (
    payload: Omit<HooksWorkflowsUpsertHookInput, "expectedRevision" | "confirmSystem">,
    requiresSystemConfirm: boolean,
  ) => void;
}) {
  const gt = useGT();
  const groupId = useId();
  const eventId = useId();
  const matcherId = useId();
  const commandId = useId();
  const argsId = useId();
  const timeoutId = useId();
  const onFailureId = useId();
  const conditionIfId = useId();

  const initialEntry = target.mode === "edit" ? target.entry : null;
  const defaultHarness: HookHarness = initialEntry
    ? initialEntry.harness
    : target.mode === "create"
      ? target.defaultHarness
      : "antigravity";
  const [harness, setHarness] = useState<HookHarness>(defaultHarness);
  const [groupName, setGroupName] = useState(initialEntry?.groupName ?? "custom-hooks");
  const [event, setEvent] = useState(initialEntry?.event ?? "PreToolUse");
  const [matcher, setMatcher] = useState(
    initialEntry ? (initialEntry.matcher ?? "") : defaultHarness === "antigravity" ? "*" : "",
  );
  const [command, setCommand] = useState(initialEntry?.command ?? "");
  const [argsText, setArgsText] = useState(initialEntry ? initialEntry.args.join("\n") : "");
  const [timeoutText, setTimeoutText] = useState(
    initialEntry?.timeout !== null && initialEntry?.timeout !== undefined
      ? String(initialEntry.timeout)
      : "",
  );
  const [onFailure, setOnFailure] = useState(initialEntry?.onFailure ?? "");
  const [conditionIf, setConditionIf] = useState(initialEntry?.conditionIf ?? "");
  const [errorText, setErrorText] = useState<string | null>(null);

  const isAntigravity = harness === "antigravity";
  const showMatcher = !isAntigravity || antigravityEventUsesMatcher(event);
  const commonEvents: readonly string[] = isAntigravity
    ? COMMON_ANTIGRAVITY_EVENTS
    : COMMON_CLAUDE_EVENTS;
  const eventOptions = commonEvents.includes(event) ? commonEvents : [event, ...commonEvents];

  function handleSave() {
    const trimmedEvent = event.trim();
    const trimmedCommand = command.trim();
    if (!isValidEventName(trimmedEvent)) {
      setErrorText(gt`Enter a valid lifecycle event name (letters, digits, hyphens, underscores).`);
      return;
    }
    if (isAntigravity && !isValidAntigravityGroupName(groupName)) {
      setErrorText(gt`Enter a valid group name (letters, digits, dots, hyphens, underscores).`);
      return;
    }
    if (trimmedCommand.length === 0) {
      setErrorText(gt`Command is required.`);
      return;
    }

    let timeoutValue: number | null = null;
    if (timeoutText.trim().length > 0) {
      const parsed = Number(timeoutText.trim());
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 3600) {
        setErrorText(gt`Timeout must be a number between 1 and 3600 seconds.`);
        return;
      }
      timeoutValue = parsed;
    }

    setErrorText(null);
    const basePayload: Omit<HooksWorkflowsUpsertHookInput, "expectedRevision" | "confirmSystem"> = {
      harness,
      mode: target.mode === "edit" ? "update" : "create",
      ...(isAntigravity ? { groupName: groupName.trim() } : {}),
      event: trimmedEvent,
      ...(isAntigravity
        ? { format: showMatcher ? "matcher_wrapper" : "direct_command" }
        : { format: "matcher_wrapper" }),
      ...(showMatcher
        ? {
            matcher: isAntigravity ? matcher.trim() || "*" : matcher.trim() || null,
          }
        : { matcher: null }),
      command: trimmedCommand,
      ...(!isAntigravity ? { args: parseMultilineArgs(argsText) } : {}),
      timeout: timeoutValue,
      ...(!isAntigravity
        ? {
            onFailure: onFailure.trim().length > 0 ? onFailure.trim() : null,
            conditionIf: conditionIf.trim().length > 0 ? conditionIf.trim() : null,
          }
        : {}),
      ...(initialEntry
        ? {
            entryIndex: initialEntry.entryIndex,
            subHookIndex: initialEntry.subHookIndex,
          }
        : {}),
    };

    const requiresSystemConfirm = initialEntry?.origin === "system";
    onSubmit(basePayload, requiresSystemConfirm);
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {target.mode === "edit" ? gt`Edit lifecycle hook` : gt`Add lifecycle hook`}
        </DialogTitle>
        <DialogDescription>
          {isAntigravity
            ? gt`Saved to ~/.gemini/config/hooks.json under its named hook group.`
            : gt`Saved under hooks in ~/.claude/settings.json without altering other settings.`}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-4">
          {target.mode === "create" ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">{gt`Harness`}</span>
              <ToggleGroup
                value={[harness]}
                onValueChange={(values) => {
                  const next = values[0];
                  if ((next === "antigravity" || next === "claude") && next !== harness) {
                    setHarness(next);
                    const nextEvents: readonly string[] =
                      next === "antigravity" ? COMMON_ANTIGRAVITY_EVENTS : COMMON_CLAUDE_EVENTS;
                    if (!nextEvents.includes(event)) {
                      setEvent(nextEvents[0] ?? "PreToolUse");
                    }
                    setMatcher((prev) => {
                      if (next === "claude" && prev === "*") return "";
                      if (next === "antigravity" && prev === "") return "*";
                      return prev;
                    });
                  }
                }}
              >
                <ToggleGroupItem value="antigravity">{gt`Antigravity`}</ToggleGroupItem>
                <ToggleGroupItem value="claude">{gt`Claude Code`}</ToggleGroupItem>
              </ToggleGroup>
            </div>
          ) : null}

          {isAntigravity ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={groupId} className="text-xs font-medium text-muted-foreground">
                {gt`Group name`}
              </label>
              <Input
                id={groupId}
                value={groupName}
                disabled={target.mode === "edit"}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder={gt`e.g. gardening`}
              />
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={eventId} className="text-xs font-medium text-muted-foreground">
                {gt`Lifecycle event`}
              </label>
              <Select
                value={event}
                disabled={target.mode === "edit"}
                onValueChange={(value) => {
                  if (value) setEvent(value);
                }}
              >
                <SelectTrigger id={eventId}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {eventOptions.map((ev) => (
                    <SelectItem key={ev} value={ev}>
                      {ev}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor={timeoutId} className="text-xs font-medium text-muted-foreground">
                {gt`Timeout (seconds, optional)`}
              </label>
              <Input
                id={timeoutId}
                type="number"
                min={1}
                max={3600}
                value={timeoutText}
                onChange={(e) => setTimeoutText(e.target.value)}
                placeholder="30"
              />
            </div>
          </div>

          {showMatcher ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={matcherId} className="text-xs font-medium text-muted-foreground">
                {gt`Tool matcher regex`}
              </label>
              <Input
                id={matcherId}
                value={matcher}
                onChange={(e) => setMatcher(e.target.value)}
                placeholder={isAntigravity ? gt`edit_file|write_file` : gt`Write|Edit`}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <label htmlFor={commandId} className="text-xs font-medium text-muted-foreground">
              {gt`Command`}
            </label>
            <Textarea
              id={commandId}
              rows={3}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={
                isAntigravity ? gt`node /path/to/hook.mjs --harness antigravity` : gt`node`
              }
            />
          </div>

          {!isAntigravity ? (
            <>
              <div className="flex flex-col gap-1.5">
                <label htmlFor={argsId} className="text-xs font-medium text-muted-foreground">
                  {gt`Arguments (optional, one per line)`}
                </label>
                <Textarea
                  id={argsId}
                  rows={3}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={"/path/to/hook.mjs\n--harness\nclaude"}
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={onFailureId}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {gt`On failure (optional)`}
                  </label>
                  <Input
                    id={onFailureId}
                    value={onFailure}
                    onChange={(e) => setOnFailure(e.target.value)}
                    placeholder="ignore"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={conditionIfId}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {gt`Condition (if, optional)`}
                  </label>
                  <Input
                    id={conditionIfId}
                    value={conditionIf}
                    onChange={(e) => setConditionIf(e.target.value)}
                    placeholder=""
                  />
                </div>
              </div>
            </>
          ) : null}

          {errorText ? <p className="text-xs text-destructive">{errorText}</p> : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" disabled={saving} onClick={onClose}>
          {gt`Cancel`}
        </Button>
        <Button disabled={saving} onClick={handleSave}>
          {target.mode === "edit" ? gt`Save changes` : gt`Add hook`}
        </Button>
      </DialogFooter>
    </>
  );
}
