import React, { useState } from "react";
import {
  Activity,
  Blocks,
  BookOpen,
  Bot,
  CheckSquare,
  FolderGit2,
  LayoutDashboard,
  MoreHorizontal,
  Scale,
  Settings,
  Smartphone,
  Sparkles,
  SlidersHorizontal,
  Workflow,
} from "lucide-react";
import { Popover, Tooltip } from "../ui";
import { useTranslation } from "../../i18n";

export type RailDestinationId =
  | "workspace"
  | "dashboard"
  | "tasks"
  | "automations"
  | "artifacts"
  | "skills"
  | "memory"
  | "plugins"
  | "mobile"
  | "diagnostics"
  | "settings";

export interface AppRailProps {
  activeView: RailDestinationId;
  onSelectView: (view: RailDestinationId) => void;
  onOpenSettings: () => void;
  onOpenLicenses: () => void;
  onOpenSetupGuide: () => void;
  autoHide: boolean;
  onToggleAutoHide: () => void;
  unreadAttentionCount?: number;
}

interface RailItemSpec {
  id: RailDestinationId;
  labelKey: string;
  icon: React.ReactNode;
  defaultPinned: boolean;
}

const RAIL_ITEMS: RailItemSpec[] = [
  { id: "workspace", labelKey: "nav.workspaces", icon: <FolderGit2 className="h-4 w-4" />, defaultPinned: true },
  { id: "dashboard", labelKey: "nav.dashboard", icon: <LayoutDashboard className="h-4 w-4" />, defaultPinned: true },
  { id: "tasks", labelKey: "nav.tasks", icon: <CheckSquare className="h-4 w-4" />, defaultPinned: true },
  { id: "automations", labelKey: "nav.automations", icon: <Workflow className="h-4 w-4" />, defaultPinned: true },
  { id: "artifacts", labelKey: "nav.artifacts", icon: <Sparkles className="h-4 w-4" />, defaultPinned: false },
  { id: "skills", labelKey: "nav.skills", icon: <Bot className="h-4 w-4" />, defaultPinned: false },
  { id: "memory", labelKey: "nav.memory", icon: <BookOpen className="h-4 w-4" />, defaultPinned: true },
  { id: "plugins", labelKey: "nav.plugins", icon: <Blocks className="h-4 w-4" />, defaultPinned: false },
  { id: "mobile", labelKey: "nav.mobile", icon: <Smartphone className="h-4 w-4" />, defaultPinned: false },
  { id: "diagnostics", labelKey: "nav.diagnostics", icon: <Activity className="h-4 w-4" />, defaultPinned: true },
];

export function AppRail({
  activeView,
  onSelectView,
  onOpenSettings,
  onOpenLicenses,
  onOpenSetupGuide,
  autoHide,
  onToggleAutoHide,
  unreadAttentionCount = 0,
}: AppRailProps) {
  const { t } = useTranslation();
  const [pinnedIds, setPinnedIds] = useState<Set<RailDestinationId>>(
    () => new Set(RAIL_ITEMS.filter((i) => i.defaultPinned).map((i) => i.id))
  );
  const [moreOpen, setMoreOpen] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [hoverRevealed, setHoverRevealed] = useState(false);

  const visibleItems = RAIL_ITEMS.filter((i) => pinnedIds.has(i.id));
  const overflowItems = RAIL_ITEMS.filter((i) => !pinnedIds.has(i.id));

  const togglePinned = (id: RailDestinationId) => {
    setPinnedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id) && next.size > 2) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (autoHide && !hoverRevealed) {
    return (
      <div
        onMouseEnter={() => setHoverRevealed(true)}
        className="w-1.5 shrink-0 cursor-pointer bg-transparent hover:bg-[var(--color-harpia-accent)]/40"
        title="Show App Rail"
      />
    );
  }

  return (
    <nav
      aria-label="Primary App Rail"
      onMouseLeave={() => {
        if (autoHide) setHoverRevealed(false);
      }}
      className="flex w-[52px] shrink-0 flex-col items-center justify-between border-r border-[var(--border)] bg-[var(--worktree-sidebar)] py-2.5 select-none"
    >
      <div className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenSetupGuide}
          title="Harpia Studio Setup Guide"
          className="mb-1 flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--color-harpia-accent)] text-xs font-bold text-white shadow-sm"
        >
          H
        </button>

        {visibleItems.map((item) => {
          const active = activeView === item.id;
          const showBadge = item.id === "dashboard" && unreadAttentionCount > 0;
          return (
            <Tooltip key={item.id} content={t(item.labelKey)} side="right">
              <button
                type="button"
                aria-label={t(item.labelKey)}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectView(item.id)}
                className={`relative flex h-9 w-9 items-center justify-center rounded-lg ${
                  active
                    ? "bg-[var(--tab-active)] text-[var(--color-harpia-accent)] shadow-sm ring-1 ring-[var(--border)]"
                    : "text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
                }`}
              >
                {item.icon}
                {showBadge && (
                  <span className="harpia-tabular absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--unread)] px-1 text-[9px] font-bold text-white">
                    {unreadAttentionCount > 9 ? "9+" : unreadAttentionCount}
                  </span>
                )}
              </button>
            </Tooltip>
          );
        })}

        {overflowItems.length > 0 && (
          <Popover
            open={moreOpen}
            onOpenChange={setMoreOpen}
            side="bottom"
            align="start"
            className="min-w-[175px] p-1"
            trigger={
              <button
                type="button"
                aria-label="More views"
                onClick={() => setMoreOpen((v) => !v)}
                className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
            }
          >
            <div className="flex flex-col gap-0.5">
              {overflowItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setMoreOpen(false);
                    onSelectView(item.id);
                  }}
                  className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs ${
                    activeView === item.id
                      ? "bg-[var(--tab-active)] text-[var(--color-harpia-accent)]"
                      : "text-[var(--popover-foreground)] hover:bg-[var(--muted)]"
                  }`}
                >
                  {item.icon}
                  <span>{t(item.labelKey)}</span>
                </button>
              ))}
            </div>
          </Popover>
        )}
      </div>

      <div className="flex flex-col items-center gap-1.5">
        <Popover
          open={customizeOpen}
          onOpenChange={setCustomizeOpen}
          side="top"
          align="start"
          className="w-52 p-2"
          trigger={
            <button
              type="button"
              aria-label="Customize App Rail"
              title="Customize App Rail"
              onClick={() => setCustomizeOpen((v) => !v)}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
          }
        >
          <div className="mb-1.5 text-[11px] font-semibold text-[var(--foreground)]">
            Customize Rail
          </div>
          <div className="flex flex-col gap-1">
            {RAIL_ITEMS.map((item) => (
              <label
                key={item.id}
                className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-xs hover:bg-[var(--muted)]"
              >
                <span>{t(item.labelKey)}</span>
                <input
                  type="checkbox"
                  checked={pinnedIds.has(item.id)}
                  onChange={() => togglePinned(item.id)}
                  className="accent-[var(--color-harpia-accent)]"
                />
              </label>
            ))}
            <div className="my-1 h-px bg-[var(--border)]" />
            <label className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-xs hover:bg-[var(--muted)]">
              <span>Auto-hide rail</span>
              <input
                type="checkbox"
                checked={autoHide}
                onChange={onToggleAutoHide}
                className="accent-[var(--color-harpia-accent)]"
              />
            </label>
          </div>
        </Popover>

        <Tooltip content={t("nav.settings")} side="right">
          <button
            type="button"
            aria-label={t("nav.settings")}
            onClick={onOpenSettings}
            className={`flex h-9 w-9 items-center justify-center rounded-lg ${
              activeView === "settings"
                ? "bg-[var(--tab-active)] text-[var(--color-harpia-accent)]"
                : "text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
            }`}
          >
            <Settings className="h-4 w-4" />
          </button>
        </Tooltip>

        <Tooltip content={t("nav.licenses")} side="right">
          <button
            type="button"
            aria-label={t("nav.licenses")}
            onClick={onOpenLicenses}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
          >
            <Scale className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
    </nav>
  );
}

export function ZoomOverlay({ zoomPercent }: { zoomPercent: number }) {
  const [visible, setVisible] = useState(false);
  const [lastShown, setLastShown] = useState(zoomPercent);

  React.useEffect(() => {
    if (zoomPercent === lastShown) return;
    setLastShown(zoomPercent);
    setVisible(true);
    const id = setTimeout(() => setVisible(false), 1200);
    return () => clearTimeout(id);
  }, [zoomPercent, lastShown]);

  if (!visible) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed top-4 right-4 z-[85] rounded-lg border border-[var(--border)] bg-[var(--popover)] px-3 py-1.5 font-mono text-xs font-semibold text-[var(--foreground)] shadow-xl"
    >
      Zoom {zoomPercent}%
    </div>
  );
}
