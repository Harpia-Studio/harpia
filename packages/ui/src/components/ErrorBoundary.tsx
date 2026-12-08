import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

export interface ErrorBoundaryProps {
  title?: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const message =
      error instanceof Error
        ? error.message || "Unexpected rendering error"
        : typeof error === "string" && error.length > 0
          ? error
          : "Unexpected rendering error";
    return {
      hasError: true,
      message,
    };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error captured in state for in-pane recovery without crashing the shell.
  }

  private handleReset = () => {
    this.setState({ hasError: false, message: "" });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="flex h-full min-h-[200px] flex-col items-center justify-center rounded-xl border border-red-500/35 bg-harpia-surface p-6 text-center"
        >
          <AlertTriangle className="h-6 w-6 text-red-400" />
          <h2 className="mt-2.5 text-sm font-semibold text-harpia-text">
            {this.props.title ?? "View failed to render"}
          </h2>
          <p className="mt-1 max-w-md font-mono text-xs text-red-200/90">{this.state.message}</p>
          <button
            type="button"
            onClick={this.handleReset}
            className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-harpia-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-harpia-accent-hover"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reload View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
