import "./init-desktop-env";
import React from "react";
import ReactDOM from "react-dom/client";
import "@harpia/ui/styles.css";
import { TauriTransport, WebSocketTransport } from "@harpia/protocol";
import { WorkspaceSpacePanel, Toaster } from "@harpia/ui";

const transport =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window
    ? new TauriTransport()
    : new WebSocketTransport();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="min-h-screen bg-[var(--app-canvas)] p-4 text-[var(--foreground)]">
      <WorkspaceSpacePanel transport={transport} />
      <Toaster />
    </div>
  </React.StrictMode>
);
