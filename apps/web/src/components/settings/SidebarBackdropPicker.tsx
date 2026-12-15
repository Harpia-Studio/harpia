import { DEFAULT_SIDEBAR_BACKDROP, type SidebarBackdrop } from "@harpia/contracts/settings";
import { CheckIcon } from "lucide-react";
import { msg, useGT, useMessages, type Msg } from "gt-react";

import { cn } from "../../lib/utils";
import { HarpiaWordmark, HarpiaWordmarkLetters } from "../HarpiaWordmark";
import { StageBackdropArt } from "../SidebarStageBackdrop";
import { SettingResetButton } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

interface SidebarBackdropOption {
  readonly id: SidebarBackdrop;
  readonly label: string | Msg;
}

const SIDEBAR_BACKDROP_OPTIONS: ReadonlyArray<SidebarBackdropOption> = [
  { id: "none", label: msg({ context: "sidebar header artwork" })`None` },
  { id: "starlight", label: msg({ context: "sidebar header artwork" })`Starlight` },
  { id: "blueprint", label: msg({ context: "sidebar header artwork" })`Blueprint` },
  { id: "pcb", label: msg({ context: "sidebar header artwork" })`Circuit` },
  { id: "topography", label: msg({ context: "sidebar header artwork" })`Topography` },
  { id: "aurora", label: msg({ context: "sidebar header artwork" })`Aurora` },
  { id: "prism", label: msg({ context: "sidebar header artwork" })`Prism` },
  { id: "bayou", label: msg({ context: "sidebar header artwork" })`Bayou` },
  { id: "tea-time", label: msg({ context: "sidebar header artwork" })`Tea Time` },
];

export function SidebarBackdropPicker({
  value,
  onChange,
}: {
  readonly value: SidebarBackdrop;
  readonly onChange: (next: SidebarBackdrop) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const entry = setting("sidebar-backdrop");

  return (
    <div id={entry.id} className="space-y-3">
      <div className="flex min-h-8 items-center justify-between gap-3 px-3 pt-5 sm:px-4">
        <h3 className="text-base font-semibold text-foreground">{entry.title}</h3>
        {value !== DEFAULT_SIDEBAR_BACKDROP ? (
          <SettingResetButton
            ariaLabel={gt`Reset header artwork to default`}
            onClick={() => onChange(DEFAULT_SIDEBAR_BACKDROP)}
          />
        ) : null}
      </div>

      <div
        aria-label={entry.title}
        className="grid w-full gap-2"
        role="group"
        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 10.75rem), 1fr))" }}
      >
        {SIDEBAR_BACKDROP_OPTIONS.map((option) => {
          const isActive = value === option.id;
          const hasArtwork = option.id !== "none";
          const label = m(option.label);

          return (
            <button
              aria-label={label}
              aria-pressed={isActive}
              className={cn(
                "group flex cursor-pointer flex-col items-stretch gap-1.5 rounded-xl border p-1.5 text-left outline-none transition-[background-color,border-color,transform] duration-150 ease-out active:scale-[0.985] focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-7 focus-visible:outline-foreground/60 motion-reduce:transition-none motion-reduce:active:scale-100",
                isActive
                  ? "border-transparent bg-accent/30 ring-2 ring-inset ring-ring forced-colors:bg-[Highlight]"
                  : "border-border/70 bg-card/60 hover:bg-accent/10",
              )}
              data-sidebar-backdrop-option={option.id}
              key={option.id}
              onClick={() => onChange(option.id)}
              type="button"
            >
              <div
                aria-hidden="true"
                className="relative h-18 w-full overflow-hidden rounded-lg bg-sidebar ring-1 ring-inset ring-border/40"
              >
                {hasArtwork ? (
                  <div className="sidebar-stage-backdrop pointer-events-none absolute inset-x-0 top-0 h-17 overflow-hidden transition-transform duration-150 ease-out [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:group-hover:scale-100">
                    <StageBackdropArt variant={option.id} />
                  </div>
                ) : null}

                {/* Miniature sidebar header chrome */}
                <div className="relative z-10 flex items-center justify-between gap-2 px-2.5 pt-2.5">
                  <span
                    className={cn(
                      "inline-flex min-w-0 items-center gap-1 text-3xs font-semibold tracking-tight",
                      hasArtwork ? "text-white" : "text-foreground",
                    )}
                  >
                    <HarpiaWordmark className="size-3 shrink-0" />
                    <HarpiaWordmarkLetters aria-hidden="true" className="h-2 w-auto shrink-0" />
                  </span>

                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-0.5 rounded-full p-0.5",
                      hasArtwork
                        ? "bg-black/30 ring-1 ring-white/15"
                        : "bg-muted/80 ring-1 ring-border/70",
                    )}
                  >
                    <span
                      className={cn(
                        "h-2 w-4 rounded-full",
                        hasArtwork ? "bg-white/30" : "bg-background shadow-2xs",
                      )}
                    />
                    <span
                      className={cn(
                        "h-2 w-3.5 rounded-full",
                        hasArtwork ? "bg-white/10" : "bg-transparent",
                      )}
                    />
                  </span>
                </div>

                {/* Miniature sidebar body hint showing fade transition */}
                <div className="relative z-10 flex items-center justify-between px-2.5 pt-3">
                  <span
                    className={cn(
                      "h-1.5 w-14 rounded-full",
                      hasArtwork ? "bg-foreground/18" : "bg-foreground/15",
                    )}
                  />
                  <span className="flex items-center gap-1">
                    <span className="size-2 rounded-xs bg-foreground/14" />
                    <span className="size-2 rounded-xs bg-foreground/14" />
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between gap-1.5 px-1.5 pb-0.5">
                <span
                  className={cn(
                    "truncate text-xs font-medium",
                    isActive
                      ? "text-foreground"
                      : "text-muted-foreground group-hover:text-foreground",
                  )}
                >
                  {label}
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-3.5 shrink-0 items-center justify-center rounded-full bg-ring text-primary-foreground transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
                    isActive ? "scale-100 opacity-100" : "scale-75 opacity-0",
                  )}
                >
                  <CheckIcon className="size-2.5" strokeWidth={2.75} />
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
