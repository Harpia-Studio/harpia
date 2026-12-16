import { T, useGT } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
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
import { toastManager } from "../ui/toast";

/** A step's outcome: the page to approve on (null: already signed in), or why it failed. */
export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

export interface McpSignInStartValue {
  readonly authorizationUrl: string | null;
  readonly loopbackListening?: boolean | undefined;
}

type SignIn =
  | { readonly phase: "starting" }
  | {
      readonly phase: "waiting" | "ready" | "finishing";
      readonly url: string;
      readonly loopbackListening: boolean;
    }
  | {
      readonly phase: "failed";
      readonly url: string | null;
      readonly loopbackListening: boolean;
      readonly message: string;
    };

/**
 * Browser OAuth sign-in for an MCP server. When the environment listens on the loopback callback
 * address, Harpia opens the browser and finishes automatically once approved; manual URL paste
 * stays collapsed as a fallback for remote environments or native-agent flows.
 */
export function useMcpSignInDialog(
  options: {
    readonly server: string;
    readonly start: () => Promise<McpSignInStep<McpSignInStartValue>>;
    readonly complete: (
      callbackUrl: string | undefined,
      signal?: AbortSignal,
    ) => Promise<McpSignInStep<unknown>>;
  } | null,
) {
  const gt = useGT();
  const formId = useId();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [signIn, setSignIn] = useState<SignIn | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  // Counts attempts, so a result that lands after a close or a restart changes nothing.
  const attempt = useRef(0);
  const loopbackAbort = useRef<AbortController | null>(null);
  // A second thread may report the same failure while the browser is open.
  const [active, setActive] = useState<typeof options>(null);

  const abortLoopback = () => {
    loopbackAbort.current?.abort();
    loopbackAbort.current = null;
  };

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- abort any pending loopback RPC when the dialog host unmounts
  useEffect(
    () => () => {
      loopbackAbort.current?.abort();
      loopbackAbort.current = null;
    },
    [],
  );

  const close = () => {
    abortLoopback();
    attempt.current += 1;
    setSignIn(null);
    setActive(null);
    setManualOpen(false);
  };
  const done = (server: string) => {
    close();
    toastManager.add({ type: "success", title: gt`Signed in to ${{ server }}` });
  };
  const waitForLoopback = async (
    flow: NonNullable<typeof options>,
    url: string,
    current: number,
    controller: AbortController,
  ) => {
    const result = await flow.complete(undefined, controller.signal);
    if (controller.signal.aborted || current !== attempt.current) return;
    if (loopbackAbort.current === controller) loopbackAbort.current = null;
    if (!result.ok) {
      setSignIn({
        phase: "failed",
        url,
        loopbackListening: true,
        message: result.message,
      });
    } else {
      done(flow.server);
    }
  };
  const begin = async () => {
    const flow = active ?? options;
    if (!flow) return;
    abortLoopback();
    const current = ++attempt.current;
    setActive(flow);
    setSignIn({ phase: "starting" });
    setCallbackUrl("");
    setManualOpen(false);
    const result = await flow.start();
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({
        phase: "failed",
        url: null,
        loopbackListening: false,
        message: result.message,
      });
    } else if (result.value.authorizationUrl === null) {
      done(flow.server);
    } else {
      const { authorizationUrl, loopbackListening = false } = result.value;
      void ensureLocalApi().shell.openExternal(authorizationUrl);
      if (loopbackListening) {
        const controller = new AbortController();
        loopbackAbort.current = controller;
        setSignIn({ phase: "waiting", url: authorizationUrl, loopbackListening: true });
        void waitForLoopback(flow, authorizationUrl, current, controller);
      } else {
        setManualOpen(true);
        setSignIn({ phase: "ready", url: authorizationUrl, loopbackListening: false });
      }
    }
  };
  const finish = async (url: string, loopbackListening: boolean) => {
    if (!active || callbackUrl.trim().length === 0) return;
    abortLoopback();
    const current = attempt.current;
    setSignIn({ phase: "finishing", url, loopbackListening });
    const result = await active.complete(callbackUrl.trim());
    if (current !== attempt.current) return;
    if (!result.ok) {
      setSignIn({ phase: "failed", url, loopbackListening, message: result.message });
    } else {
      done(active.server);
    }
  };
  const url = signIn !== null && signIn.phase !== "starting" ? signIn.url : null;
  const loopbackListening =
    signIn !== null && signIn.phase !== "starting" ? signIn.loopbackListening : false;
  const showManualForm = url !== null && (!loopbackListening || manualOpen);
  const showRetry = signIn?.phase === "failed" && (url === null || !manualOpen);

  const dialog = active && (
    <Dialog
      open={signIn !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Sign in to ${{ server: active.server }}`}</DialogTitle>
          <DialogDescription>
            {loopbackListening ? (
              <T>Approve access in your browser. Harpia finishes sign-in automatically.</T>
            ) : (
              <T>
                Approve access in your browser. It then opens a page that may not load: copy that
                page's address and paste it here.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {signIn?.phase === "starting" ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" aria-hidden />
              <T>Starting sign-in…</T>
            </div>
          ) : null}
          {url !== null ? (
            <div className="grid gap-4">
              {signIn?.phase === "waiting" ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner size="sm" aria-hidden />
                  <T>Waiting for browser approval…</T>
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void ensureLocalApi().shell.openExternal(url)}
                >
                  <ExternalLinkIcon aria-hidden />
                  <T>Open sign-in page</T>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => copyToClipboard(url)}>
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  <T>Copy link</T>
                </Button>
              </div>
              {loopbackListening ? (
                <button
                  type="button"
                  className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  aria-expanded={manualOpen}
                  onClick={() => setManualOpen((open) => !open)}
                >
                  {manualOpen ? (
                    <ChevronDownIcon className="size-3.5" aria-hidden />
                  ) : (
                    <ChevronRightIcon className="size-3.5" aria-hidden />
                  )}
                  <T>Signing in on another device? Paste redirect URL</T>
                </button>
              ) : null}
              {showManualForm ? (
                <form
                  id={formId}
                  className="grid gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void finish(url, loopbackListening);
                  }}
                >
                  <label className="grid gap-1.5 text-sm">
                    <T>Address of the page your browser opened</T>
                    <Input
                      // Browsers can hide `http://`, which the environment adds back.
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      value={callbackUrl}
                      maxLength={16_384}
                      disabled={signIn?.phase === "finishing"}
                      onChange={(event) => setCallbackUrl(event.target.value)}
                    />
                  </label>
                </form>
              ) : null}
            </div>
          ) : null}
          {signIn?.phase === "failed" ? (
            <p role="alert" className="mt-3 text-sm text-destructive-foreground">
              {signIn.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={close}>
            <T>Cancel</T>
          </Button>
          {showRetry ? (
            <Button onClick={() => void begin()}>
              <T>Try again</T>
            </Button>
          ) : showManualForm ? (
            <Button
              type="submit"
              form={formId}
              disabled={signIn?.phase === "finishing" || callbackUrl.trim().length === 0}
            >
              <T>Finish sign-in</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );

  return { begin, dialog };
}
