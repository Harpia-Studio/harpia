import { createFileRoute } from "@tanstack/react-router";
import { HooksWorkflowsSettingsPanel } from "../components/settings/hooks/HooksWorkflowsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/hooks")({
  component: HooksWorkflowsSettingsPanel,
});
