import "./init-web-env";
import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { finishBootSplash, updateBootSplashStage } from "@harpia/brand";
import { WebSocketTransport } from "@harpia/protocol";
import { StudioAppRoot } from "@harpia/studio-ui";
import { WebConnect, type WebConnectSubmitPayload } from "./WebConnect";
import {
  clearStoredAuthToken,
  defaultWsUrlFromLocation,
  probeAndAcquireWsConnection,
  readStoredAuthToken,
  resolveSafeWsUrl,
  storeAuthToken,
} from "./web-auth";

updateBootSplashStage(1, "Connecting core...", 0.52);

const queryWs = resolveSafeWsUrl(
  new URLSearchParams(window.location.search).get("ws")?.trim()
);
const envWs = resolveSafeWsUrl((import.meta.env.VITE_HARPIA_WS_URL as string | undefined)?.trim());
const initialBaseWsUrl = queryWs ?? envWs ?? defaultWsUrlFromLocation();

type BootState =
  | { phase: "probing" }
  | { phase: "auth"; wsUrl: string; error: string | null }
  | { phase: "ready"; transport: WebSocketTransport };

function WebBootstrap(): React.JSX.Element | null {
  const [state, setState] = useState<BootState>({ phase: "probing" });

  useEffect(() => {
    let cancelled = false;
    const savedToken = readStoredAuthToken();

    void probeAndAcquireWsConnection({
      baseWsUrl: initialBaseWsUrl,
      token: savedToken,
      explicitSubmit: false,
    }).then((result) => {
      if (cancelled) return;
      if (result.status === "ready") {
        const transport = new WebSocketTransport(result.wsUrl);
        setState({ phase: "ready", transport });
        window.setTimeout(() => {
          finishBootSplash("Ready");
        }, 600);
        return;
      }
      if (savedToken) {
        clearStoredAuthToken();
      }
      finishBootSplash("Authentication required");
      setState({
        phase: "auth",
        wsUrl: initialBaseWsUrl,
        error: result.error,
      });
    });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (state.phase !== "ready") return;
    const current = state.transport;
    return () => {
      current.close();
    };
  }, [state]);

  const handleConnect = useCallback(async ({ wsUrl, token }: WebConnectSubmitPayload) => {
    const result = await probeAndAcquireWsConnection({
      baseWsUrl: wsUrl,
      token,
      explicitSubmit: true,
    });
    if (result.status === "ready") {
      if (result.authRequired) {
        storeAuthToken(token);
      } else {
        clearStoredAuthToken();
      }
      const transport = new WebSocketTransport(result.wsUrl);
      setState({ phase: "ready", transport });
      return null;
    }
    clearStoredAuthToken();
    return result.error ?? "Authentication required.";
  }, []);

  if (state.phase === "probing") {
    return null;
  }

  if (state.phase === "auth") {
    return (
      <WebConnect
        defaultWsUrl={state.wsUrl}
        initialError={state.error}
        onConnect={handleConnect}
      />
    );
  }

  return <StudioAppRoot transport={state.transport} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<WebBootstrap />);
}
