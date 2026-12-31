import { useAtomValue } from "@effect/atom-react";
import {
  ANDROID_AVD_NAME_PATTERN,
  type DeviceHostSummary,
  type DevicePlatform,
  type DeviceSummary,
  type EnvironmentId,
} from "@harpia/contracts";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { deviceCreateOptionsQuery, deviceEnvironment } from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";

export function CreateDeviceDialog(props: {
  readonly dialogKey: string;
  readonly environmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<DeviceHostSummary>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (device: DeviceSummary) => void;
}) {
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  if (!props.open || props.hosts.length === 0) return null;
  const submitting = submittingKey === props.dialogKey;
  const handleOpenChange = (next: boolean) => {
    if (submitting && !next) return;
    props.onOpenChange(next);
  };
  return (
    <Dialog open={props.open} onOpenChange={handleOpenChange}>
      <DialogPopup showCloseButton={!submitting}>
        <CreateDeviceDialogBody
          key={props.dialogKey}
          environmentId={props.environmentId}
          hosts={props.hosts}
          submitting={submitting}
          onSubmittingChange={(next) => setSubmittingKey(next ? props.dialogKey : null)}
          onClose={() => props.onOpenChange(false)}
          onCreated={props.onCreated}
        />
      </DialogPopup>
    </Dialog>
  );
}

function CreateDeviceDialogBody(props: {
  readonly environmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<DeviceHostSummary>;
  readonly submitting: boolean;
  readonly onSubmittingChange: (submitting: boolean) => void;
  readonly onClose: () => void;
  readonly onCreated: (device: DeviceSummary) => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const create = useAtomCommand(deviceEnvironment.create, { reportFailure: false });
  const { submitting, onSubmittingChange } = props;

  const [selectedHostId, setSelectedHostId] = useState(props.hosts[0]!.id);
  const host = props.hosts.find((candidate) => candidate.id === selectedHostId) ?? props.hosts[0]!;
  const availablePlatforms = host.platforms
    .filter((entry) => entry.available)
    .map((entry) => entry.platform);

  const [selectedPlatform, setSelectedPlatform] = useState<DevicePlatform>(
    availablePlatforms[0] ?? "android",
  );
  const platform: DevicePlatform = availablePlatforms.includes(selectedPlatform)
    ? selectedPlatform
    : (availablePlatforms[0] ?? "android");

  const optionsResult = useAtomValue(
    deviceCreateOptionsQuery({
      environmentId: props.environmentId,
      input: { hostId: host.id },
    }),
  );
  const loadingOptions = optionsResult._tag === "Initial" || optionsResult.waiting;
  const optionsError =
    optionsResult._tag === "Failure" ? formatEnvironmentQueryError(optionsResult.cause) : null;
  const options = optionsResult._tag === "Success" ? optionsResult.value : null;
  const runtimes = options ? options[platform].runtimes : [];

  const [selectedRuntime, setSelectedRuntime] = useState<string>("");
  const activeRuntime =
    runtimes.find((entry) => entry.value === selectedRuntime) ?? runtimes[0] ?? null;
  const models = activeRuntime?.models ?? [];

  const [selectedModel, setSelectedModel] = useState<string>("");
  const activeModel =
    models.find((entry) => entry.value === selectedModel) ??
    models.find((entry) => entry.supported) ??
    models[0] ??
    null;

  const [name, setName] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const trimmedName = name.trim();
  const androidNameInvalid =
    platform === "android" &&
    trimmedName.length > 0 &&
    (!ANDROID_AVD_NAME_PATTERN.test(trimmedName) ||
      !/^[A-Za-z0-9]/.test(trimmedName) ||
      trimmedName.includes(".."));
  const iosNameInvalid = platform === "ios" && trimmedName.startsWith("-");
  const nameInvalid = androidNameInvalid || iosNameInvalid;

  const canSubmit =
    !submitting &&
    !loadingOptions &&
    !nameInvalid &&
    activeRuntime !== null &&
    activeModel !== null;

  const handleSubmit = async () => {
    if (!canSubmit || !activeRuntime || !activeModel) return;
    onSubmittingChange(true);
    setSubmitError(null);
    const result = await create({
      environmentId: props.environmentId,
      input: {
        hostId: host.id,
        platform,
        runtime: activeRuntime.value,
        deviceType: activeModel.value,
        ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
        boot: false,
      },
    });
    onSubmittingChange(false);
    if (result._tag === "Failure") {
      setSubmitError(formatEnvironmentQueryError(result.cause));
      return;
    }
    props.onClose();
    props.onCreated(result.value);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>New virtual device</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Create a dedicated simulator or emulator for parallel threads using an installed runtime
            or Android system image.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          {props.hosts.length > 1 ? (
            <div className="space-y-1.5 text-sm">
              <span>
                <T>Device host</T>
              </span>
              <Select
                value={host.id}
                disabled={submitting}
                onValueChange={(value) => {
                  if (typeof value !== "string") return;
                  setSelectedHostId(value);
                  setSelectedRuntime("");
                  setSelectedModel("");
                  setSubmitError(null);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Device host`}>
                  <SelectValue>
                    {(value: string) =>
                      props.hosts.find((candidate) => candidate.id === value)?.label ?? value
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {props.hosts.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          {availablePlatforms.length > 1 ? (
            <div className="space-y-1.5 text-sm">
              <span>
                <T>Platform</T>
              </span>
              <Select
                value={platform}
                disabled={submitting}
                onValueChange={(value) => {
                  if (value !== "ios" && value !== "android") return;
                  setSelectedPlatform(value);
                  setSelectedRuntime("");
                  setSelectedModel("");
                  setSubmitError(null);
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Platform`}>
                  <SelectValue>
                    {(value: string) =>
                      value === "ios" ? gt`iOS Simulator` : gt`Android Emulator`
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {availablePlatforms.map((entry) => (
                    <SelectItem key={entry} value={entry}>
                      {entry === "ios" ? gt`iOS Simulator` : gt`Android Emulator`}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          {loadingOptions ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
              <Spinner size="xs" />
              <T>Loading installed runtimes and device profiles…</T>
            </div>
          ) : optionsError ? (
            <p role="alert" className="text-xs text-destructive">
              {optionsError}
            </p>
          ) : runtimes.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {platform === "ios" ? (
                <T>
                  No available iOS simulator runtimes were found on this host. Install one in Xcode.
                </T>
              ) : (
                <T>
                  No installed Android system images were found on this host. Install one in Android
                  Studio's SDK Manager.
                </T>
              )}
            </p>
          ) : (
            <>
              <div className="space-y-1.5 text-sm">
                <span>{platform === "ios" ? <T>iOS runtime</T> : <T>Android system image</T>}</span>
                <Select
                  value={activeRuntime?.value ?? ""}
                  disabled={submitting}
                  onValueChange={(value) => {
                    if (typeof value !== "string") return;
                    setSelectedRuntime(value);
                    setSelectedModel("");
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={platform === "ios" ? gt`iOS runtime` : gt`Android system image`}
                  >
                    <SelectValue>
                      {(value: string) =>
                        runtimes.find((entry) => entry.value === value)?.label ?? value
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {runtimes.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1.5 text-sm">
                <span>
                  <T>Device profile</T>
                </span>
                <Select
                  value={activeModel?.value ?? ""}
                  disabled={submitting || models.length === 0}
                  onValueChange={(value) => {
                    if (typeof value !== "string") return;
                    setSelectedModel(value);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Device profile`}>
                    <SelectValue>
                      {(value: string) =>
                        models.find((entry) => entry.value === value)?.label ?? value
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {models.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1.5 text-sm">
                <label htmlFor={nameId}>
                  <T>Name (optional)</T>
                </label>
                <Input
                  id={nameId}
                  size="sm"
                  maxLength={128}
                  disabled={submitting}
                  value={name}
                  placeholder={gt`Leave blank for an automatic parallel name`}
                  onChange={(event) => {
                    setName(event.target.value);
                    setSubmitError(null);
                  }}
                />
                {androidNameInvalid ? (
                  <p role="alert" className="text-xs text-destructive">
                    <T>
                      Start with a letter or number and use only letters, numbers, dots,
                      underscores, or hyphens.
                    </T>
                  </p>
                ) : iosNameInvalid ? (
                  <p role="alert" className="text-xs text-destructive">
                    <T>Name cannot start with a hyphen.</T>
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Leave blank to create a Harpia-managed parallel slot that can be deleted from
                      the Device panel later.
                    </T>
                  </p>
                )}
              </div>
            </>
          )}

          {submitError ? (
            <p role="alert" className="text-xs text-destructive">
              {submitError}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting}
          onClick={props.onClose}
        >
          <T>Cancel</T>
        </Button>
        <Button type="button" size="sm" disabled={!canSubmit} onClick={() => void handleSubmit()}>
          {submitting ? <Spinner size="xs" /> : null}
          <T>Create &amp; start</T>
        </Button>
      </DialogFooter>
    </>
  );
}
