import { createFileRoute } from "@tanstack/react-router";
import { PluginsSkillsSettingsPanel } from "../components/settings/PluginsSkillsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/skills")({
  component: PluginsSkillsSettingsPanel,
});
