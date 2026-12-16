import { HarpiaWordmark as HarpiaBrandWordmark } from "@harpia/brand/react";
import { T } from "gt-react";
import { CheckIcon, CircleHelpIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { HarpiaWordmark as HarpiaCrest } from "./HarpiaWordmark";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export type HarpiaFeatureLockupSize = "sm" | "md" | "lg";

const LOCKUP_ICON_SIZE: Readonly<Record<HarpiaFeatureLockupSize, string>> = {
  sm: "size-3.5",
  md: "size-4.5",
  lg: "size-5.5",
};

const LOCKUP_WORDMARK_HEIGHT: Readonly<Record<HarpiaFeatureLockupSize, number>> = {
  sm: 9,
  md: 11,
  lg: 13,
};

const LOCKUP_TEXT_SIZE: Readonly<Record<HarpiaFeatureLockupSize, string>> = {
  sm: "text-xs",
  md: "text-sm",
  lg: "text-base",
};

/**
 * Standard Harpia product-feature lockup: official geometric crest + programmatic vector HARPIA
 * wordmark (`@harpia/brand/react`) + feature name, with optional status badge and trailing info
 * trigger (`HarpiaFeatureInfo`).
 */
export function HarpiaFeatureLockup({
  feature,
  size = "md",
  badge,
  info,
  className,
}: {
  readonly feature: ReactNode;
  readonly size?: HarpiaFeatureLockupSize;
  readonly badge?: ReactNode;
  readonly info?: ReactNode;
  readonly className?: string;
}) {
  return (
    <span className={cn("inline-flex flex-wrap items-center gap-2", className)}>
      <span className="inline-flex items-center gap-1.5">
        <HarpiaCrest
          aria-hidden
          className={cn(LOCKUP_ICON_SIZE[size], "shrink-0 text-foreground")}
        />
        <HarpiaBrandWordmark
          height={LOCKUP_WORDMARK_HEIGHT[size]}
          color="currentColor"
          title=""
          aria-label="Harpia"
          className="shrink-0 text-foreground"
        />
      </span>
      <span className={cn("font-medium text-foreground", LOCKUP_TEXT_SIZE[size])}>{feature}</span>
      {badge}
      {info}
    </span>
  );
}

/** Circular `?` icon button with a hover tooltip that opens a feature info dialog. */
export function HarpiaFeatureInfoTrigger({
  tooltip,
  ariaLabel,
  onClick,
}: {
  readonly tooltip: string;
  readonly ariaLabel?: string | undefined;
  readonly onClick: () => void;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={ariaLabel ?? tooltip}
          onClick={onClick}
          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
        />
      }
      label={tooltip}
    >
      <CircleHelpIcon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export interface HarpiaFeatureComparisonCard {
  readonly label: ReactNode;
  readonly metric?: ReactNode;
  readonly description: ReactNode;
  readonly barWidthClass: string;
  readonly tone: "muted" | "warning" | "success";
}

export interface HarpiaFeatureStep {
  readonly id: string;
  readonly title?: ReactNode;
  readonly description: ReactNode;
}

export interface HarpiaFeatureDetailItem {
  readonly id: string;
  readonly title: ReactNode;
  readonly badge?: ReactNode;
  readonly description: ReactNode;
}

export interface HarpiaFeatureDetailSection {
  readonly id: string;
  readonly heading: ReactNode;
  readonly items: ReadonlyArray<HarpiaFeatureDetailItem>;
}

export interface HarpiaFeatureMatrixRow {
  readonly id: string;
  readonly label: ReactNode;
  readonly before: ReactNode;
  readonly beforeTone?: "warning" | "muted";
  readonly after: ReactNode;
}

export interface HarpiaFeatureComparisonMatrix {
  readonly aspectHeader: ReactNode;
  readonly beforeHeader: ReactNode;
  readonly afterHeader: ReactNode;
  readonly rows: ReadonlyArray<HarpiaFeatureMatrixRow>;
}

export interface HarpiaFeatureInfoDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly feature: ReactNode;
  readonly badge?: ReactNode;
  readonly tagline: ReactNode;
  readonly comparison?: {
    readonly before: HarpiaFeatureComparisonCard;
    readonly after: HarpiaFeatureComparisonCard;
  };
  readonly matrix?: HarpiaFeatureComparisonMatrix;
  readonly steps?: {
    readonly heading: ReactNode;
    readonly items: ReadonlyArray<HarpiaFeatureStep>;
  };
  readonly sections?: ReadonlyArray<HarpiaFeatureDetailSection>;
  readonly children?: ReactNode;
  readonly closeLabel?: ReactNode;
}

function ComparisonCard({
  card,
  emphasized,
}: {
  readonly card: HarpiaFeatureComparisonCard;
  readonly emphasized: boolean;
}) {
  const barTone =
    card.tone === "success"
      ? "bg-success"
      : card.tone === "warning"
        ? "bg-warning/75"
        : "bg-muted-foreground/45";
  const metricTone = card.tone === "success" ? "text-success-foreground" : "text-muted-foreground";

  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg border p-3",
        emphasized ? "border-border bg-card" : "border-border/60 bg-muted/20",
      )}
    >
      <div className="flex flex-col gap-0.5">
        <span
          className={cn(
            "text-xs leading-5 font-medium",
            emphasized ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {card.label}
        </span>
        {card.metric !== undefined ? (
          <span className={cn("font-mono text-xs tabular-nums", metricTone)}>{card.metric}</span>
        ) : null}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full", card.barWidthClass, barTone)} />
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">{card.description}</p>
    </div>
  );
}

function ComparisonMatrix({ matrix }: { readonly matrix: HarpiaFeatureComparisonMatrix }) {
  return (
    <div className="overflow-hidden rounded-lg border border-border/60">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)] bg-muted/35 text-2xs font-medium text-muted-foreground">
        <div className="px-3 py-2">{matrix.aspectHeader}</div>
        <div className="px-3 py-2">{matrix.beforeHeader}</div>
        <div className="px-3 py-2 text-success-foreground">{matrix.afterHeader}</div>
      </div>
      <div className="divide-y divide-border/50">
        {matrix.rows.map((row) => (
          <div
            key={row.id}
            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)] text-xs"
          >
            <div className="flex items-center px-3 py-2 text-muted-foreground">{row.label}</div>
            <div
              className={cn(
                "flex items-center gap-1.5 px-3 py-2",
                row.beforeTone === "warning" ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {row.beforeTone === "warning" ? (
                <TriangleAlertIcon aria-hidden className="size-3 shrink-0" />
              ) : null}
              <span>{row.before}</span>
            </div>
            <div className="flex items-center gap-1.5 bg-success/5 px-3 py-2 font-medium text-foreground">
              <CheckIcon aria-hidden className="size-3 shrink-0 text-success-foreground" />
              <span>{row.after}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Standard explainer modal for branded Harpia features. */
export function HarpiaFeatureInfoDialog({
  open,
  onOpenChange,
  feature,
  badge,
  tagline,
  comparison,
  matrix,
  steps,
  sections,
  children,
  closeLabel,
}: HarpiaFeatureInfoDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <HarpiaFeatureLockup feature={feature} size="lg" badge={badge} />
          </DialogTitle>
          <DialogDescription>{tagline}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {comparison !== undefined ? (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <ComparisonCard card={comparison.before} emphasized={false} />
                <ComparisonCard card={comparison.after} emphasized />
              </div>
            ) : null}

            {matrix !== undefined && matrix.rows.length > 0 ? (
              <ComparisonMatrix matrix={matrix} />
            ) : null}

            {steps !== undefined && steps.items.length > 0 ? (
              <div className="space-y-2">
                <h4 className="text-xs font-medium text-muted-foreground">{steps.heading}</h4>
                <ol className="space-y-2 text-xs leading-relaxed text-muted-foreground">
                  {steps.items.map((step, index) => (
                    <li key={step.id} className="flex gap-2.5">
                      <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-2xs font-medium text-foreground">
                        {index + 1}
                      </span>
                      <span>
                        {step.title !== undefined ? (
                          <>
                            <strong className="font-medium text-foreground">
                              {step.title}
                            </strong>{" "}
                          </>
                        ) : null}
                        {step.description}
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}

            {sections?.map((section) => (
              <div key={section.id} className="space-y-2">
                <h4 className="text-xs font-medium text-muted-foreground">{section.heading}</h4>
                <div className="divide-y divide-border/50 rounded-lg border border-border/60">
                  {section.items.map((item) => (
                    <div key={item.id} className="space-y-1 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-foreground">{item.title}</span>
                        {item.badge}
                      </div>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {item.description}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            {children}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose render={<Button variant="outline" size="sm" />}>
            {closeLabel ?? <T>Got it</T>}
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Self-contained `?` hover-tooltip trigger + branded explainer dialog. */
export function HarpiaFeatureInfo({
  tooltip,
  ariaLabel,
  ...dialogProps
}: Omit<HarpiaFeatureInfoDialogProps, "open" | "onOpenChange"> & {
  readonly tooltip: string;
  readonly ariaLabel?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <HarpiaFeatureInfoTrigger
        tooltip={tooltip}
        ariaLabel={ariaLabel}
        onClick={() => setOpen(true)}
      />
      <HarpiaFeatureInfoDialog open={open} onOpenChange={setOpen} {...dialogProps} />
    </>
  );
}
