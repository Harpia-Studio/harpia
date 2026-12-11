import "./init-desktop-env";
import React from "react";
import ReactDOM from "react-dom/client";
import "@harpia/ui/styles.css";
import { TauriTransport, WebSocketTransport } from "@harpia/protocol";
import { AgentDashboard, Toaster } from "@harpia/ui";

const transport =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
    ? new TauriTransport()
    : new WebSocketTransport();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="flex h-screen flex-col bg-[var(--app-canvas)] text-[var(--foreground)]">
      <AgentDashboard transport={transport} workspaces={[]} onRevealWorkspace={() => {}} />
      <Toaster />
    </div>
  </React.StrictMode>
);
