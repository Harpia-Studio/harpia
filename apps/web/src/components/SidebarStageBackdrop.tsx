import type { SidebarBackdrop } from "@harpia/contracts/settings";
import { useId } from "react";

import { useSidebarBackdrop } from "../hooks/useSettings";

export type SidebarBackdropVariant = Exclude<SidebarBackdrop, "none">;

const STAGE_BACKDROP_VIEW_BOX = "0 0 8192 96";

function resolveSidebarBackdropVariant(backdrop: SidebarBackdrop): SidebarBackdropVariant | null {
  return backdrop === "none" ? null : backdrop;
}

export function useSidebarBackdropVariant(): SidebarBackdropVariant | null {
  return resolveSidebarBackdropVariant(useSidebarBackdrop());
}

export function SidebarStageBackdrop({
  variant,
  className,
}: {
  variant: SidebarBackdropVariant;
  className?: string;
}) {
  return (
    <div
      aria-hidden
      className={
        className ??
        "sidebar-stage-backdrop pointer-events-none absolute inset-x-0 top-0 z-0 h-20 select-none overflow-hidden"
      }
    >
      <StageBackdropArt variant={variant} />
    </div>
  );
}

export function StageBackdropArt({
  variant,
  compact = false,
}: {
  variant: SidebarBackdropVariant;
  compact?: boolean;
}) {
  switch (variant) {
    case "starlight":
      return <StarlightArt compact={compact} />;
    case "blueprint":
      return <BlueprintArt compact={compact} />;
    case "pcb":
      return <CircuitPcbArt compact={compact} />;
    case "topography":
      return <TopographyArt compact={compact} />;
    case "aurora":
      return <AuroraArt compact={compact} />;
    case "prism":
      return <PrismArt compact={compact} />;
    case "bayou":
      return <BayouArt compact={compact} />;
    case "tea-time":
      return <TeaTimeArt compact={compact} />;
  }
}

export function StageBackdropButtonArt({ variant }: { variant: SidebarBackdropVariant }) {
  return <StageBackdropArt variant={variant} compact />;
}

const STARLIGHT_STARS: ReadonlyArray<{
  cx: number;
  cy: number;
  r: number;
  opacity: number;
}> = [
  { cx: 14, cy: 10, r: 0.6, opacity: 0.85 },
  { cx: 38, cy: 22, r: 0.4, opacity: 0.55 },
  { cx: 58, cy: 8, r: 0.5, opacity: 0.7 },
  { cx: 84, cy: 16, r: 0.4, opacity: 0.5 },
  { cx: 104, cy: 7, r: 0.6, opacity: 0.8 },
  { cx: 126, cy: 20, r: 0.4, opacity: 0.55 },
  { cx: 148, cy: 11, r: 0.5, opacity: 0.7 },
  { cx: 170, cy: 24, r: 0.4, opacity: 0.5 },
  { cx: 192, cy: 9, r: 0.6, opacity: 0.8 },
  { cx: 214, cy: 18, r: 0.4, opacity: 0.55 },
  { cx: 236, cy: 8, r: 0.5, opacity: 0.7 },
  { cx: 258, cy: 20, r: 0.45, opacity: 0.6 },
  { cx: 278, cy: 11, r: 0.55, opacity: 0.75 },
  { cx: 26, cy: 34, r: 0.4, opacity: 0.45 },
  { cx: 118, cy: 34, r: 0.4, opacity: 0.45 },
  { cx: 202, cy: 32, r: 0.4, opacity: 0.5 },
  { cx: 268, cy: 34, r: 0.4, opacity: 0.45 },
];

const STARLIGHT_SPARKLES: ReadonlyArray<{ x: number; y: number }> = [
  { x: 70, y: 28 },
  { x: 160, y: 36 },
  { x: 246, y: 26 },
];

function StarlightArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-stage-night-sky`;
  const glowId = `${idPrefix}-stage-night-glow`;
  const cloudId = `${idPrefix}-stage-night-cloud`;
  const softId = `${idPrefix}-stage-night-soft`;
  const starsId = `${idPrefix}-stage-night-stars`;
  const glowsId = `${idPrefix}-stage-night-glows`;

  return (
    <svg
      data-stage-art="starlight"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "96 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="24"
          y1="0"
          x2="264"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-night-bottom)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--stage-night-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-night-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(216 18) rotate(137) scale(120 84)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-night-glow-highlight)" }} stopOpacity="0.4" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-night-glow-secondary)" }}
            stopOpacity="0.16"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={cloudId} x1="0" y1="60" x2="288" y2="96" gradientUnits="userSpaceOnUse">
          <stop style={{ stopColor: "var(--stage-night-highlight)" }} stopOpacity="0.5" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-night-secondary)" }}
            stopOpacity="0.62"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-tertiary)" }} stopOpacity="0.5" />
        </linearGradient>
        <filter id={softId} x="-24" y="-24" width="336" height="144" filterUnits="userSpaceOnUse">
          <feGaussianBlur stdDeviation="4" />
        </filter>
        <pattern id={starsId} width="288" height="96" patternUnits="userSpaceOnUse">
          <g style={{ fill: "var(--stage-night-line)" }}>
            {STARLIGHT_STARS.map((star) => (
              <circle
                key={`${star.cx}-${star.cy}`}
                cx={star.cx}
                cy={star.cy}
                r={star.r}
                fillOpacity={star.opacity}
              />
            ))}
          </g>
          <g
            style={{ stroke: "var(--stage-night-sparkle)" }}
            strokeLinecap="round"
            strokeOpacity="0.7"
            strokeWidth="0.6"
          >
            {STARLIGHT_SPARKLES.map((sparkle) => (
              <g key={`${sparkle.x}-${sparkle.y}`}>
                <path d={`M${sparkle.x - 1.5} ${sparkle.y}H${sparkle.x + 1.5}`} />
                <path d={`M${sparkle.x} ${sparkle.y - 1.5}V${sparkle.y + 1.5}`} />
              </g>
            ))}
          </g>
        </pattern>
        <pattern id={glowsId} width="640" height="96" patternUnits="userSpaceOnUse">
          <rect width="640" height="96" fill={`url(#${glowId})`} />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${skyId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${starsId})`} />

      <g filter={`url(#${softId})`}>
        <path
          d="M-12 88C-12 74 0 63 14 63C18 50 30 41 44 41C58 41 70 49 74 62C79 57 86 54 94 54C110 54 123 66 124 82C132 83 138 88 141 96H-12V88Z"
          fill={`url(#${cloudId})`}
        />
      </g>
      <g filter={`url(#${softId})`}>
        <path
          d="M150 96C151 84 161 75 173 75C176 64 186 57 198 57C210 57 220 64 223 75C231 75 238 80 241 87C250 87 257 91 260 96H150Z"
          fill={`url(#${cloudId})`}
          fillOpacity="0.8"
        />
      </g>
    </svg>
  );
}

function BlueprintArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const paperId = `${idPrefix}-stage-bp-paper`;
  const glowId = `${idPrefix}-stage-bp-glow`;
  const celesteGlowId = `${idPrefix}-stage-bp-glow-celeste`;
  const violetGlowId = `${idPrefix}-stage-bp-glow-violet`;
  const minorGridId = `${idPrefix}-stage-bp-grid-minor`;
  const majorGridId = `${idPrefix}-stage-bp-grid-major`;
  const rulerId = `${idPrefix}-stage-bp-ruler`;
  const glowsId = `${idPrefix}-stage-bp-glows`;
  const annotationsId = `${idPrefix}-stage-bp-annotations`;

  return (
    <svg
      data-stage-art="blueprint"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "64 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={paperId}
          x1="60"
          y1="0"
          x2="220"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-art-bottom)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--stage-art-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-art-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(216 14) rotate(137) scale(120 84)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-highlight)" }} stopOpacity="0.4" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-art-secondary)" }}
            stopOpacity="0.16"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id={celesteGlowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(474 44) rotate(166) scale(156 92)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-celeste-highlight)" }} stopOpacity="0.34" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-art-celeste-secondary)" }}
            stopOpacity="0.18"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <radialGradient
          id={violetGlowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(704 18) rotate(145) scale(132 88)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-violet-highlight)" }} stopOpacity="0.3" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-art-tertiary)" }}
            stopOpacity="0.14"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <pattern id={minorGridId} width="8" height="8" patternUnits="userSpaceOnUse">
          <path
            d="M8 0H0V8"
            style={{ stroke: "var(--stage-art-grid-line)" }}
            strokeOpacity="0.14"
            strokeWidth="0.5"
          />
        </pattern>
        <pattern id={majorGridId} width="32" height="32" patternUnits="userSpaceOnUse">
          <path
            d="M32 0H0V32"
            style={{ stroke: "var(--stage-art-grid-line)" }}
            strokeOpacity="0.26"
            strokeWidth="0.6"
          />
        </pattern>
        <pattern id={rulerId} width="32" height="6" patternUnits="userSpaceOnUse">
          <path
            d="M4 0V2.5M12 0V2.5M20 0V4M28 0V2.5"
            style={{ stroke: "var(--stage-art-line)" }}
            strokeOpacity="0.5"
            strokeWidth="0.5"
          />
        </pattern>
        <pattern id={glowsId} width="768" height="96" patternUnits="userSpaceOnUse">
          <rect width="768" height="96" fill={`url(#${glowId})`} />
          <rect width="768" height="96" fill={`url(#${celesteGlowId})`} />
          <rect width="768" height="96" fill={`url(#${violetGlowId})`} />
        </pattern>
        <pattern id={annotationsId} width="768" height="96" patternUnits="userSpaceOnUse">
          <g
            style={{ stroke: "var(--stage-art-line)" }}
            strokeLinecap="round"
            strokeOpacity="0.6"
            strokeWidth="0.7"
          >
            <path d="M180 64H264" strokeDasharray="5 4" />
            <path d="M180 61V67M264 61V67" />
            <path d="M276 10V44" strokeDasharray="4 4" strokeOpacity="0.5" />
            <path d="M273 10H279M273 44H279" strokeOpacity="0.5" />
            <path d="M348 30H428" strokeDasharray="3.5 5" strokeOpacity="0.5" />
            <path d="M348 27V33M428 27V33" strokeOpacity="0.5" />
            <path d="M512 48V80" strokeDasharray="5 3" strokeOpacity="0.45" />
            <path d="M509 48H515M509 80H515" strokeOpacity="0.45" />
            <path d="M590 70H724" strokeDasharray="7 4" strokeOpacity="0.55" />
            <path d="M590 67V73M724 67V73" strokeOpacity="0.55" />
          </g>

          <g
            style={{ stroke: "var(--stage-art-line)" }}
            strokeLinecap="round"
            strokeOpacity="0.55"
            strokeWidth="0.6"
          >
            <path d="M34 60L38 64M38 60L34 64" />
            <path d="M228 26H234M231 23V29" />
            <path d="M143 51H149M146 48V54" />
            <path d="M316 16L322 22M322 16L316 22" />
            <path d="M468 70H476M472 66V74" />
            <path d="M558 28L564 34M564 28L558 34" />
            <path d="M742 44H750M746 40V48" />
          </g>

          <g style={{ stroke: "var(--stage-art-line)" }} strokeOpacity="0.35" strokeWidth="0.6">
            <circle cx="196" cy="38" r="13" strokeDasharray="3.5 4" />
            <path d="M196 33V43M191 38H201" strokeOpacity="0.6" strokeWidth="0.4" />
            <circle cx="414" cy="64" r="10" strokeDasharray="2.5 3.5" />
            <path d="M414 60V68M410 64H418" strokeOpacity="0.6" strokeWidth="0.4" />
            <circle cx="648" cy="32" r="15" strokeDasharray="4 5" />
            <path d="M648 26V38M642 32H654" strokeOpacity="0.6" strokeWidth="0.4" />
          </g>
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${paperId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${minorGridId})`} />
      <rect width="100%" height="96" fill={`url(#${majorGridId})`} />
      <rect width="100%" height="6" fill={`url(#${rulerId})`} />
      <rect width="100%" height="96" fill={`url(#${annotationsId})`} />
    </svg>
  );
}

const PCB_VIAS: ReadonlyArray<{ cx: number; cy: number; r: number; accent?: boolean }> = [
  { cx: 56, cy: 24, r: 2.6, accent: true },
  { cx: 112, cy: 48, r: 2.2 },
  { cx: 152, cy: 20, r: 2.4, accent: true },
  { cx: 208, cy: 56, r: 2.6, accent: true },
  { cx: 248, cy: 28, r: 2.2 },
  { cx: 304, cy: 44, r: 2.4, accent: true },
  { cx: 356, cy: 18, r: 2.2 },
];

const PCB_SMD_PADS: ReadonlyArray<{ x: number; y: number; w: number; h: number }> = [
  { x: 24, y: 52, w: 6, h: 4 },
  { x: 34, y: 52, w: 6, h: 4 },
  { x: 176, y: 36, w: 5, h: 5 },
  { x: 274, y: 58, w: 6, h: 4 },
  { x: 284, y: 58, w: 6, h: 4 },
];

function CircuitPcbArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const boardId = `${idPrefix}-stage-pcb-board`;
  const glowId = `${idPrefix}-stage-pcb-glow`;
  const gridId = `${idPrefix}-stage-pcb-grid`;
  const tracesId = `${idPrefix}-stage-pcb-traces`;
  const glowsId = `${idPrefix}-stage-pcb-glows`;

  return (
    <svg
      data-stage-art="pcb"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "48 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={boardId}
          x1="0"
          y1="0"
          x2="320"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-night-bottom)" }} />
          <stop offset="0.55" style={{ stopColor: "var(--stage-night-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-night-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(196 30) rotate(142) scale(136 74)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-highlight)" }} stopOpacity="0.28" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-art-secondary)" }}
            stopOpacity="0.14"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-night-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <pattern id={gridId} width="16" height="16" patternUnits="userSpaceOnUse">
          <path
            d="M16 0H0V16"
            style={{ stroke: "var(--stage-art-grid-line)" }}
            strokeOpacity="0.1"
            strokeWidth="0.5"
          />
        </pattern>
        <pattern id={glowsId} width="512" height="96" patternUnits="userSpaceOnUse">
          <rect width="512" height="96" fill={`url(#${glowId})`} />
        </pattern>
        <pattern id={tracesId} width="384" height="96" patternUnits="userSpaceOnUse">
          {/* Soft copper halo behind primary 45-degree routed buses */}
          <g
            style={{ stroke: "var(--stage-art-secondary)" }}
            strokeLinecap="square"
            strokeLinejoin="bevel"
            strokeOpacity="0.24"
            strokeWidth="3.6"
          >
            <path d="M0 24H40L56 24M56 24L72 40H104L112 48H140L156 32V20" />
            <path d="M152 20H184L200 36H224L240 20H280" />
            <path d="M88 96V72L104 56H164L180 40" />
            <path d="M208 56H252L268 40H296L304 44H336L352 28V18" />
          </g>

          {/* Crisp primary signal traces (orthogonal + 45° chamfers, inspired by boot-splash PCB) */}
          <g
            style={{ stroke: "var(--stage-art-highlight)" }}
            strokeLinecap="square"
            strokeLinejoin="bevel"
            strokeOpacity="0.62"
            strokeWidth="1.15"
          >
            <path d="M0 24H56L72 40H104L112 48H140L152 36V20" />
            <path d="M152 20H184L200 36H224L240 20H280L292 32H324" />
            <path d="M208 56H252L268 40H296L304 44H336L356 24V18" />
          </g>

          {/* Secondary parallel differential pair & return traces */}
          <g
            style={{ stroke: "var(--stage-art-line)" }}
            strokeLinecap="square"
            strokeLinejoin="bevel"
            strokeOpacity="0.34"
            strokeWidth="0.8"
          >
            <path d="M0 30H48L66 48H98L112 62H164L178 48V38" />
            <path d="M27 54V76L43 92H82" />
            <path d="M192 96V72L208 56" />
            <path d="M248 28V10H296L312 26H348L364 10H384" />
            <path d="M280 60V78L296 94H344L360 78H384" />
            <path d="M356 18H384" />
          </g>

          {/* SMD rectangular pads */}
          <g style={{ fill: "var(--stage-art-highlight)" }} fillOpacity="0.52">
            {PCB_SMD_PADS.map((pad) => (
              <rect
                key={`${pad.x}-${pad.y}`}
                x={pad.x}
                y={pad.y}
                width={pad.w}
                height={pad.h}
                rx="0.7"
              />
            ))}
          </g>

          {/* Hollow drill vias */}
          {PCB_VIAS.map((via) => (
            <g key={`${via.cx}-${via.cy}`}>
              <circle
                cx={via.cx}
                cy={via.cy}
                r={via.r + 1.6}
                style={{
                  fill: via.accent ? "var(--stage-art-highlight)" : "var(--stage-art-line)",
                }}
                fillOpacity={via.accent ? "0.2" : "0.12"}
              />
              <circle
                cx={via.cx}
                cy={via.cy}
                r={via.r}
                style={{
                  fill: "var(--stage-night-bottom)",
                  stroke: via.accent ? "var(--stage-art-highlight)" : "var(--stage-art-line)",
                }}
                strokeOpacity={via.accent ? "0.85" : "0.55"}
                strokeWidth="1.05"
              />
            </g>
          ))}
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${boardId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${gridId})`} />
      <rect width="100%" height="96" fill={`url(#${tracesId})`} />
    </svg>
  );
}

function TopographyArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const baseId = `${idPrefix}-stage-topo-base`;
  const glowId = `${idPrefix}-stage-topo-glow`;
  const glowsId = `${idPrefix}-stage-topo-glows`;
  const contoursId = `${idPrefix}-stage-topo-contours`;

  return (
    <svg
      data-stage-art="topography"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "64 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={baseId}
          x1="0"
          y1="0"
          x2="320"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-art-bottom)" }} />
          <stop offset="0.52" style={{ stopColor: "var(--stage-art-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-art-top)" }} />
        </linearGradient>
        <radialGradient
          id={glowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(220 26) rotate(148) scale(160 88)"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-highlight)" }} stopOpacity="0.32" />
          <stop
            offset="0.55"
            style={{ stopColor: "var(--stage-art-secondary)" }}
            stopOpacity="0.14"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-bottom)" }} stopOpacity="0" />
        </radialGradient>
        <pattern id={glowsId} width="576" height="96" patternUnits="userSpaceOnUse">
          <rect width="576" height="96" fill={`url(#${glowId})`} />
        </pattern>
        <pattern id={contoursId} width="384" height="96" patternUnits="userSpaceOnUse">
          {/* Soft topographic elevation bands */}
          <path
            d="M0 74C46 56 88 46 138 58C188 70 226 84 282 68C326 55 358 60 384 74V96H0Z"
            style={{ fill: "var(--stage-art-highlight)" }}
            fillOpacity="0.08"
          />
          <path
            d="M0 44C54 24 102 18 158 34C212 50 258 58 318 38C346 28 368 34 384 44V96H0Z"
            style={{ fill: "var(--stage-art-secondary)" }}
            fillOpacity="0.09"
          />

          {/* Primary index contour curves */}
          <g style={{ stroke: "var(--stage-art-line)" }} strokeOpacity="0.46" strokeWidth="0.95">
            <path d="M0 16C48 6 96 4 148 18C202 32 252 34 304 16C334 6 362 9 384 16" />
            <path d="M0 44C54 24 102 18 158 34C212 50 258 58 318 38C346 28 368 34 384 44" />
            <path d="M0 74C46 56 88 46 138 58C188 70 226 84 282 68C326 55 358 60 384 74" />
          </g>

          {/* Intermediate fine contour curves */}
          <g style={{ stroke: "var(--stage-art-line)" }} strokeOpacity="0.24" strokeWidth="0.6">
            <path d="M0 30C52 14 100 11 154 26C208 41 255 46 312 27C342 17 366 21 384 30" />
            <path d="M0 59C50 40 96 32 148 46C200 60 242 71 300 53C336 42 362 47 384 59" />
            <path
              d="M0 86C48 70 92 64 140 74C190 84 234 94 288 82C330 72 358 76 384 86"
              strokeDasharray="4 4"
            />
          </g>

          {/* Subtle summit rings and survey ticks */}
          <g
            style={{ stroke: "var(--stage-art-highlight)" }}
            strokeOpacity="0.48"
            strokeWidth="0.65"
          >
            <ellipse cx="96" cy="36" rx="22" ry="8" />
            <ellipse cx="96" cy="36" rx="10" ry="3.6" />
            <path d="M96 33.5V38.5M93.5 36H98.5" />
            <ellipse cx="294" cy="24" rx="18" ry="6.5" />
            <path d="M294 21.5V26.5M291.5 24H296.5" />
          </g>
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${baseId})`} />
      <rect width="100%" height="96" fill={`url(#${glowsId})`} />
      <rect width="100%" height="96" fill={`url(#${contoursId})`} />
    </svg>
  );
}

const AURORA_STARS: ReadonlyArray<{ cx: number; cy: number; r: number; opacity: number }> = [
  { cx: 28, cy: 14, r: 0.55, opacity: 0.65 },
  { cx: 92, cy: 10, r: 0.45, opacity: 0.5 },
  { cx: 164, cy: 18, r: 0.6, opacity: 0.7 },
  { cx: 242, cy: 11, r: 0.45, opacity: 0.55 },
  { cx: 318, cy: 16, r: 0.55, opacity: 0.65 },
  { cx: 368, cy: 9, r: 0.4, opacity: 0.5 },
];

function AuroraArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-stage-aurora-sky`;
  const ribbonAId = `${idPrefix}-stage-aurora-ribbon-a`;
  const ribbonBId = `${idPrefix}-stage-aurora-ribbon-b`;
  const blurId = `${idPrefix}-stage-aurora-blur`;
  const starsId = `${idPrefix}-stage-aurora-stars`;
  const raysId = `${idPrefix}-stage-aurora-rays`;

  return (
    <svg
      data-stage-art="aurora"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "72 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="0"
          y1="0"
          x2="288"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-night-bottom)" }} />
          <stop offset="0.55" style={{ stopColor: "var(--stage-night-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-night-top)" }} />
        </linearGradient>
        <linearGradient
          id={ribbonAId}
          x1="0"
          y1="8"
          x2="360"
          y2="74"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-art-highlight)" }} stopOpacity="0.62" />
          <stop
            offset="0.45"
            style={{ stopColor: "var(--stage-art-secondary)" }}
            stopOpacity="0.48"
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--stage-night-tertiary)" }}
            stopOpacity="0.18"
          />
        </linearGradient>
        <linearGradient
          id={ribbonBId}
          x1="40"
          y1="0"
          x2="340"
          y2="88"
          gradientUnits="userSpaceOnUse"
        >
          <stop style={{ stopColor: "var(--stage-night-tertiary)" }} stopOpacity="0.44" />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-art-highlight)" }}
            stopOpacity="0.52"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-secondary)" }} stopOpacity="0.12" />
        </linearGradient>
        <filter id={blurId} x="-24" y="-24" width="440" height="144" filterUnits="userSpaceOnUse">
          <feGaussianBlur stdDeviation="5.5" />
        </filter>
        <pattern id={starsId} width="384" height="96" patternUnits="userSpaceOnUse">
          <g style={{ fill: "var(--stage-night-line)" }}>
            {AURORA_STARS.map((star) => (
              <circle
                key={`${star.cx}-${star.cy}`}
                cx={star.cx}
                cy={star.cy}
                r={star.r}
                fillOpacity={star.opacity}
              />
            ))}
          </g>
        </pattern>
        <pattern id={raysId} width="384" height="96" patternUnits="userSpaceOnUse">
          <g filter={`url(#${blurId})`}>
            <path
              d="M-20 56C36 22 92 14 156 36C214 56 268 50 326 20C352 7 372 10 404 26V58C354 44 304 68 242 74C178 80 120 46 60 66C28 76 4 82 -20 84Z"
              fill={`url(#${ribbonAId})`}
            />
            <path
              d="M-12 24C44 48 106 54 176 28C236 6 294 10 356 42C374 52 388 54 404 52V78C346 72 292 42 224 54C160 66 96 86 24 66C8 62 -4 56 -12 50Z"
              fill={`url(#${ribbonBId})`}
            />
          </g>
          {/* Crisp luminous aurora crest */}
          <path
            d="M0 46C56 22 110 18 172 38C228 56 284 48 342 24C360 16 374 17 384 22"
            style={{ stroke: "var(--stage-art-highlight)" }}
            strokeOpacity="0.38"
            strokeWidth="1.2"
          />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${skyId})`} />
      <rect width="100%" height="96" fill={`url(#${starsId})`} />
      <rect width="100%" height="96" fill={`url(#${raysId})`} />
    </svg>
  );
}

function PrismArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const baseId = `${idPrefix}-stage-prism-base`;
  const sheenId = `${idPrefix}-stage-prism-sheen`;
  const facetsId = `${idPrefix}-stage-prism-facets`;

  return (
    <svg
      data-stage-art="prism"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "56 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={baseId}
          x1="0"
          y1="0"
          x2="300"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop style={{ stopColor: "var(--stage-art-bottom)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--stage-art-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-art-top)" }} />
        </linearGradient>
        <linearGradient id={sheenId} x1="0" y1="0" x2="320" y2="96" gradientUnits="userSpaceOnUse">
          <stop style={{ stopColor: "var(--stage-art-highlight)" }} stopOpacity="0.34" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-art-secondary)" }}
            stopOpacity="0.12"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-art-tertiary)" }} stopOpacity="0.24" />
        </linearGradient>
        <pattern id={facetsId} width="320" height="96" patternUnits="userSpaceOnUse">
          {/* Geometric crystalline facets echoing Harpia's faceted mark */}
          <polygon
            points="0,0 74,0 44,54 0,38"
            style={{ fill: "var(--stage-art-highlight)" }}
            fillOpacity="0.16"
          />
          <polygon
            points="74,0 148,0 112,48 44,54"
            style={{ fill: "var(--stage-art-secondary)" }}
            fillOpacity="0.14"
          />
          <polygon
            points="148,0 226,0 186,62 112,48"
            style={{ fill: "var(--stage-art-highlight)" }}
            fillOpacity="0.22"
          />
          <polygon
            points="226,0 320,0 278,44 186,62"
            style={{ fill: "var(--stage-art-tertiary)" }}
            fillOpacity="0.18"
          />
          <polygon
            points="44,54 112,48 88,96 12,96"
            style={{ fill: "var(--stage-night-bottom)" }}
            fillOpacity="0.22"
          />
          <polygon
            points="112,48 186,62 162,96 88,96"
            style={{ fill: "var(--stage-art-highlight)" }}
            fillOpacity="0.1"
          />
          <polygon
            points="186,62 278,44 252,96 162,96"
            style={{ fill: "var(--stage-night-bottom)" }}
            fillOpacity="0.16"
          />
          <polygon
            points="278,44 320,0 320,96 252,96"
            style={{ fill: "var(--stage-art-highlight)" }}
            fillOpacity="0.12"
          />

          {/* Crisp specular facet edges */}
          <g style={{ stroke: "var(--stage-art-line)" }} strokeOpacity="0.34" strokeWidth="0.65">
            <path d="M74 0L44 54L112 48L148 0" />
            <path d="M112 48L186 62L226 0" />
            <path d="M186 62L278 44L320 0" />
            <path d="M0 38L44 54L12 96" />
            <path d="M44 54L88 96L112 48" />
            <path d="M186 62L162 96M278 44L252 96" />
          </g>
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${baseId})`} />
      <rect width="100%" height="96" fill={`url(#${sheenId})`} />
      <rect width="100%" height="96" fill={`url(#${facetsId})`} />
    </svg>
  );
}

const BAYOU_FIREFLIES: ReadonlyArray<{
  cx: number;
  cy: number;
  r: number;
  halo: number;
  opacity: number;
}> = [
  { cx: 44, cy: 20, r: 1.1, halo: 4.5, opacity: 0.9 },
  { cx: 88, cy: 36, r: 0.9, halo: 3.8, opacity: 0.75 },
  { cx: 118, cy: 14, r: 1.2, halo: 5.0, opacity: 0.95 },
  { cx: 202, cy: 22, r: 1.1, halo: 4.6, opacity: 0.85 },
  { cx: 242, cy: 40, r: 0.95, halo: 4.0, opacity: 0.78 },
  { cx: 282, cy: 16, r: 1.15, halo: 4.8, opacity: 0.9 },
  { cx: 322, cy: 32, r: 0.9, halo: 3.6, opacity: 0.72 },
  { cx: 358, cy: 18, r: 1.05, halo: 4.2, opacity: 0.85 },
];

const BAYOU_STARS: ReadonlyArray<{ cx: number; cy: number; r: number; opacity: number }> = [
  { cx: 18, cy: 10, r: 0.6, opacity: 0.75 },
  { cx: 64, cy: 8, r: 0.5, opacity: 0.6 },
  { cx: 102, cy: 18, r: 0.45, opacity: 0.55 },
  { cx: 188, cy: 9, r: 0.55, opacity: 0.7 },
  { cx: 230, cy: 12, r: 0.45, opacity: 0.6 },
  { cx: 294, cy: 10, r: 0.6, opacity: 0.75 },
  { cx: 342, cy: 14, r: 0.5, opacity: 0.6 },
];

function BayouArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const skyId = `${idPrefix}-bayou-sky`;
  const moonGlowId = `${idPrefix}-bayou-moon-glow`;
  const rainbowBlurId = `${idPrefix}-bayou-rainbow-blur`;
  const fireflyGlowId = `${idPrefix}-bayou-firefly-glow`;
  const headGradId = `${idPrefix}-bayou-head`;
  const padGradId = `${idPrefix}-bayou-pad`;
  const repeatBgId = `${idPrefix}-bayou-repeat`;

  return (
    <svg
      data-stage-art="bayou"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "122 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={skyId}
          x1="0"
          y1="0"
          x2="320"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-bayou-sky-0)" }} />
          <stop offset="0.52" style={{ stopColor: "var(--stage-bayou-sky-1)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-bayou-sky-2)" }} />
        </linearGradient>
        <radialGradient
          id={moonGlowId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(160 24) scale(132 68)"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-bayou-glow)" }} stopOpacity="0.28" />
          <stop
            offset="0.5"
            style={{ stopColor: "var(--stage-bayou-glow-mid)" }}
            stopOpacity="0.12"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-bayou-sky-0)" }} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={fireflyGlowId} cx="50%" cy="50%" r="50%">
          <stop
            offset="0"
            style={{ stopColor: "var(--stage-bayou-firefly-bright)" }}
            stopOpacity="0.95"
          />
          <stop
            offset="0.45"
            style={{ stopColor: "var(--stage-bayou-firefly-gold)" }}
            stopOpacity="0.35"
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--stage-bayou-firefly-gold)" }}
            stopOpacity="0"
          />
        </radialGradient>
        <linearGradient
          id={headGradId}
          x1="138"
          y1="24"
          x2="164"
          y2="52"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-frog-skin-light)" }} />
          <stop offset="0.55" style={{ stopColor: "var(--stage-frog-skin-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-frog-skin-dark)" }} />
        </linearGradient>
        <linearGradient
          id={padGradId}
          x1="118"
          y1="58"
          x2="188"
          y2="76"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-bayou-pad-light)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-bayou-pad-dark)" }} />
        </linearGradient>
        <filter
          id={rainbowBlurId}
          x="-20"
          y="-20"
          width="380"
          height="136"
          filterUnits="userSpaceOnUse"
        >
          <feGaussianBlur stdDeviation="2.6" />
        </filter>
        <pattern id={repeatBgId} width="384" height="96" patternUnits="userSpaceOnUse">
          {/* Stars */}
          <g style={{ fill: "var(--stage-bayou-star)" }}>
            {BAYOU_STARS.map((star) => (
              <circle
                key={`${star.cx}-${star.cy}`}
                cx={star.cx}
                cy={star.cy}
                r={star.r}
                fillOpacity={star.opacity}
              />
            ))}
          </g>
          {/* Glowing golden fireflies */}
          {BAYOU_FIREFLIES.map((fly) => (
            <g key={`${fly.cx}-${fly.cy}`}>
              <circle cx={fly.cx} cy={fly.cy} r={fly.halo} fill={`url(#${fireflyGlowId})`} />
              <circle
                cx={fly.cx}
                cy={fly.cy}
                r={fly.r}
                style={{ fill: "var(--stage-bayou-firefly-core)" }}
                fillOpacity={fly.opacity}
              />
            </g>
          ))}
          {/* Waterline mist shimmer */}
          <path
            d="M0 72C48 68 96 76 144 72C192 68 240 76 288 72C336 68 364 73 384 72V96H0Z"
            style={{ fill: "var(--stage-bayou-mist)" }}
            fillOpacity="0.45"
          />
          <path
            d="M28 76H62M216 78H256M312 75H354"
            style={{ stroke: "var(--stage-bayou-ripple)" }}
            strokeOpacity="0.22"
            strokeWidth="0.9"
            strokeLinecap="round"
          />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${skyId})`} />
      <rect width="100%" height="96" fill={`url(#${moonGlowId})`} />

      {/* Soft twilight rainbow arc */}
      <g filter={`url(#${rainbowBlurId})`} opacity="0.28" strokeLinecap="round">
        <path
          d="M26 78C72 10 218 8 286 76"
          style={{ stroke: "var(--stage-bayou-rainbow-red)" }}
          strokeWidth="3"
        />
        <path
          d="M30 80C75 15 215 13 282 78"
          style={{ stroke: "var(--stage-bayou-rainbow-amber)" }}
          strokeWidth="2.8"
        />
        <path
          d="M34 82C78 20 212 18 278 80"
          style={{ stroke: "var(--stage-bayou-rainbow-green)" }}
          strokeWidth="2.8"
        />
        <path
          d="M38 84C81 25 209 23 274 82"
          style={{ stroke: "var(--stage-bayou-rainbow-sky)" }}
          strokeWidth="2.8"
        />
        <path
          d="M42 86C84 30 206 28 270 84"
          style={{ stroke: "var(--stage-bayou-rainbow-violet)" }}
          strokeWidth="2.6"
        />
      </g>

      <rect width="100%" height="96" fill={`url(#${repeatBgId})`} />

      {/* Crescent moon in open sky */}
      <path
        d="M222 10C216.5 11.2 213 16.5 214.4 22C215.8 27.5 221.3 30.8 226.8 29.4C222.5 28.9 219.2 25.4 218.9 21C218.6 16.6 220.2 12.6 222 10Z"
        style={{ fill: "var(--stage-frog-cream)" }}
        fillOpacity="0.82"
      />

      {/* Silhouetted bayou reeds & cattails */}
      <g style={{ stroke: "var(--stage-bayou-reed)" }} strokeLinecap="round" strokeWidth="1.6">
        <path d="M16 96C15 74 18 52 22 36" />
        <path d="M26 96C27 78 31 62 36 48" />
        <path d="M276 96C274 74 270 56 266 42" />
        <path d="M288 96C290 76 294 58 300 44" />
      </g>
      <g style={{ fill: "var(--stage-bayou-cattail)" }}>
        <rect x="19.5" y="34" width="4.2" height="12" rx="2.1" transform="rotate(10 21.6 40)" />
        <rect x="263.5" y="40" width="4" height="11" rx="2" transform="rotate(-11 265.5 45.5)" />
      </g>

      {/* Lily pad & original bayou frog playing banjo */}
      <g transform="translate(8 0)">
        <ellipse
          cx="152"
          cy="70"
          rx="40"
          ry="9"
          style={{ stroke: "var(--stage-bayou-ripple)" }}
          strokeOpacity="0.24"
          strokeWidth="0.9"
        />
        <path
          d="M118 66C118 60.5 133.2 56 152 56C170.8 56 186 60.5 186 66C186 71.5 170.8 76 152 76C136.6 76 123.6 73 119.5 68.8L135 66L118 66Z"
          fill={`url(#${padGradId})`}
          style={{ stroke: "var(--stage-bayou-pad-edge)" }}
          strokeOpacity="0.35"
          strokeWidth="0.8"
        />
        <path
          d="M152 66L168 60M152 66L176 66M152 66L166 72M152 66L138 72"
          style={{ stroke: "var(--stage-bayou-glow)" }}
          strokeOpacity="0.22"
          strokeWidth="0.7"
        />

        {/* Tiny lotus blossom on lily pad */}
        <g transform="translate(178 58)">
          <path
            d="M0 4C-3 1 -5 -2 -3 -4C-1 -3 0 -1 0 4Z"
            style={{ fill: "var(--stage-bayou-lotus)" }}
          />
          <path
            d="M0 4C3 1 5 -2 3 -4C1 -3 0 -1 0 4Z"
            style={{ fill: "var(--stage-bayou-lotus)" }}
          />
          <path
            d="M0 4C-2 0 -1 -5 0 -6C1 -5 2 0 0 4Z"
            style={{ fill: "var(--stage-bayou-lotus-light)" }}
          />
          <circle cx="0" cy="1.5" r="1.4" style={{ fill: "var(--stage-bayou-firefly-gold)" }} />
        </g>

        {/* Original rounded tree frog */}
        <g>
          {/* Chubby body & pale belly */}
          <ellipse
            cx="150"
            cy="56"
            rx="13"
            ry="11"
            style={{ fill: "var(--stage-frog-skin-body)" }}
          />
          <ellipse
            cx="149"
            cy="57.5"
            rx="8.2"
            ry="7.4"
            style={{ fill: "var(--stage-frog-belly)" }}
            fillOpacity="0.85"
          />
          {/* Rounded head */}
          <ellipse cx="150" cy="39" rx="14.5" ry="10.5" fill={`url(#${headGradId})`} />
          {/* Eye bumps */}
          <circle cx="142.5" cy="29.5" r="5.6" fill={`url(#${headGradId})`} />
          <circle cx="157.5" cy="29.5" r="5.6" fill={`url(#${headGradId})`} />
          {/* Glossy round eyes */}
          <circle cx="142.5" cy="29.5" r="4.1" style={{ fill: "var(--stage-frog-eye-white)" }} />
          <circle cx="157.5" cy="29.5" r="4.1" style={{ fill: "var(--stage-frog-eye-white)" }} />
          <circle cx="143.2" cy="29.5" r="2.4" style={{ fill: "var(--stage-frog-eye-pupil)" }} />
          <circle cx="158.2" cy="29.5" r="2.4" style={{ fill: "var(--stage-frog-eye-pupil)" }} />
          <circle cx="144.1" cy="28.4" r="0.9" style={{ fill: "var(--stage-frog-eye-glint)" }} />
          <circle cx="159.1" cy="28.4" r="0.9" style={{ fill: "var(--stage-frog-eye-glint)" }} />
          {/* Rosy cheeks & cheerful smile */}
          <ellipse
            cx="139"
            cy="40.5"
            rx="2.3"
            ry="1.3"
            style={{ fill: "var(--stage-frog-cheek)" }}
            fillOpacity="0.55"
          />
          <ellipse
            cx="161"
            cy="40.5"
            rx="2.3"
            ry="1.3"
            style={{ fill: "var(--stage-frog-cheek)" }}
            fillOpacity="0.55"
          />
          <path
            d="M142.5 41.2C146.5 44.8 153.5 44.8 157.5 41.2"
            style={{ stroke: "var(--stage-frog-skin-line)" }}
            strokeWidth="1.2"
            strokeLinecap="round"
          />

          {/* Banjo neck & drumhead */}
          <path
            d="M161 54L179 39"
            style={{ stroke: "var(--stage-frog-wood-dark)" }}
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <path
            d="M177.5 37.5L181.5 40.5"
            style={{ stroke: "var(--stage-frog-wood-light)" }}
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle
            cx="160"
            cy="56"
            r="7.4"
            style={{
              fill: "var(--stage-frog-cream)",
              stroke: "var(--stage-frog-wood-mid)",
            }}
            strokeWidth="1.6"
          />
          <path
            d="M156 59L164 53"
            style={{ stroke: "var(--stage-frog-wood-dark)" }}
            strokeWidth="0.8"
          />
          {/* Strumming arm */}
          <path
            d="M142 52C146 56 153 57 159 56"
            style={{ stroke: "var(--stage-frog-skin-mid)" }}
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </g>

        {/* Floating musical notes */}
        <g style={{ fill: "var(--stage-bayou-firefly-bright)" }} fillOpacity="0.82">
          <path
            d="M185 31V22L191 20.5V29.5"
            style={{ stroke: "var(--stage-bayou-firefly-bright)" }}
            strokeWidth="1.1"
            strokeLinecap="round"
          />
          <ellipse cx="183.7" cy="31.5" rx="1.8" ry="1.3" transform="rotate(-18 183.7 31.5)" />
          <ellipse cx="189.7" cy="30" rx="1.8" ry="1.3" transform="rotate(-18 189.7 30)" />
          <path
            d="M198 23V16.5L202 15.5"
            style={{ stroke: "var(--stage-bayou-firefly-gold)" }}
            strokeWidth="1"
            strokeLinecap="round"
          />
          <ellipse cx="196.8" cy="23.4" rx="1.5" ry="1.1" transform="rotate(-18 196.8 23.4)" />
        </g>
      </g>
    </svg>
  );
}

const CAFE_BOKEH: ReadonlyArray<{
  cx: number;
  cy: number;
  r: number;
  token: string;
  opacity: number;
}> = [
  { cx: 34, cy: 22, r: 9, token: "var(--stage-tea-amber)", opacity: 0.16 },
  { cx: 74, cy: 48, r: 6.5, token: "var(--stage-bayou-pad-edge)", opacity: 0.14 },
  { cx: 102, cy: 16, r: 7.5, token: "var(--stage-tea-cream)", opacity: 0.15 },
  { cx: 214, cy: 20, r: 10, token: "var(--stage-tea-amber)", opacity: 0.17 },
  { cx: 248, cy: 48, r: 7, token: "var(--stage-bayou-glow)", opacity: 0.14 },
  { cx: 292, cy: 24, r: 8.5, token: "var(--stage-bayou-rainbow-amber)", opacity: 0.15 },
  { cx: 344, cy: 36, r: 9.5, token: "var(--stage-bayou-pad-edge)", opacity: 0.12 },
];

function TeaTimeArt({ compact = false }: { compact?: boolean }) {
  const idPrefix = useId().replaceAll(":", "");
  const bgId = `${idPrefix}-tea-bg`;
  const lampId = `${idPrefix}-tea-lamp`;
  const bokehBlurId = `${idPrefix}-tea-bokeh-blur`;
  const bokehPatternId = `${idPrefix}-tea-bokeh-pattern`;
  const headGradId = `${idPrefix}-tea-head`;
  const cupGradId = `${idPrefix}-tea-cup`;

  return (
    <svg
      data-stage-art="tea-time"
      className="h-full w-full"
      fill="none"
      preserveAspectRatio="xMinYMin slice"
      viewBox={compact ? "128 0 8192 96" : STAGE_BACKDROP_VIEW_BOX}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient
          id={bgId}
          x1="0"
          y1="0"
          x2="320"
          y2="96"
          gradientUnits="userSpaceOnUse"
          spreadMethod="reflect"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-tea-bg-0)" }} />
          <stop offset="0.52" style={{ stopColor: "var(--stage-tea-bg-1)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-tea-bg-2)" }} />
        </linearGradient>
        <radialGradient
          id={lampId}
          cx="0"
          cy="0"
          r="1"
          gradientTransform="translate(166 24) scale(136 74)"
          gradientUnits="userSpaceOnUse"
        >
          <stop
            offset="0"
            style={{ stopColor: "var(--stage-bayou-rainbow-amber)" }}
            stopOpacity="0.28"
          />
          <stop
            offset="0.52"
            style={{ stopColor: "var(--stage-frog-wood-light)" }}
            stopOpacity="0.11"
          />
          <stop offset="1" style={{ stopColor: "var(--stage-tea-bg-0)" }} stopOpacity="0" />
        </radialGradient>
        <linearGradient
          id={headGradId}
          x1="138"
          y1="22"
          x2="164"
          y2="48"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-frog-skin-light)" }} />
          <stop offset="0.55" style={{ stopColor: "var(--stage-frog-skin-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-frog-skin-dark)" }} />
        </linearGradient>
        <linearGradient
          id={cupGradId}
          x1="136"
          y1="42"
          x2="170"
          y2="68"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" style={{ stopColor: "var(--stage-frog-eye-glint)" }} />
          <stop offset="0.65" style={{ stopColor: "var(--stage-tea-cup-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--stage-tea-cup-shade)" }} />
        </linearGradient>
        <filter
          id={bokehBlurId}
          x="-24"
          y="-24"
          width="432"
          height="144"
          filterUnits="userSpaceOnUse"
        >
          <feGaussianBlur stdDeviation="3.2" />
        </filter>
        <pattern id={bokehPatternId} width="384" height="96" patternUnits="userSpaceOnUse">
          <g filter={`url(#${bokehBlurId})`}>
            {CAFE_BOKEH.map((orb) => (
              <circle
                key={`${orb.cx}-${orb.cy}`}
                cx={orb.cx}
                cy={orb.cy}
                r={orb.r}
                style={{ fill: orb.token }}
                fillOpacity={orb.opacity}
              />
            ))}
          </g>
          {/* Warm café dust sparkles */}
          <g style={{ fill: "var(--stage-frog-cream)" }} fillOpacity="0.65">
            <circle cx="52" cy="14" r="0.65" />
            <circle cx="116" cy="30" r="0.55" />
            <circle cx="204" cy="34" r="0.6" />
            <circle cx="264" cy="14" r="0.7" />
            <circle cx="326" cy="22" r="0.55" />
          </g>
          {/* Subtle café counter band */}
          <rect
            y="68"
            width="384"
            height="28"
            style={{ fill: "var(--stage-tea-counter)" }}
            fillOpacity="0.42"
          />
          <path
            d="M0 68H384"
            style={{ stroke: "var(--stage-tea-amber)" }}
            strokeOpacity="0.18"
            strokeWidth="0.8"
          />
        </pattern>
      </defs>

      <rect width="100%" height="96" fill={`url(#${bgId})`} />
      <rect width="100%" height="96" fill={`url(#${lampId})`} />
      <rect width="100%" height="96" fill={`url(#${bokehPatternId})`} />

      {/* Swirling warm tea steam rising gracefully off to the right of the teacup */}
      <g style={{ stroke: "var(--stage-frog-cream)" }} strokeLinecap="round" fill="none">
        <path
          d="M182 42C187 36 183 29 189 22C193 17 190 11 195 7"
          strokeOpacity="0.34"
          strokeWidth="1.4"
        />
        <path
          d="M190 45C196 39 193 32 199 26C203 21 201 15 205 11"
          strokeOpacity="0.24"
          strokeWidth="1.15"
        />
        <path d="M198 47C203 42 201 36 207 31" strokeOpacity="0.18" strokeWidth="1" />
      </g>

      {/* Original cozy frog sipping tea in a late-night café */}
      <g transform="translate(12 0)">
        {/* Cozy knit scarf around shoulders */}
        <path
          d="M135 49C141 46.5 161 46.5 167 49L169 56H133L135 49Z"
          style={{ fill: "var(--stage-tea-scarf)" }}
        />
        <path
          d="M136 51.5H166"
          style={{ stroke: "var(--stage-tea-scarf-stripe)" }}
          strokeOpacity="0.7"
          strokeWidth="1.2"
          strokeDasharray="3 3"
        />

        {/* Rounded head */}
        <ellipse cx="151" cy="38" rx="14.5" ry="10.5" fill={`url(#${headGradId})`} />
        {/* Eye bumps */}
        <circle cx="143.5" cy="28" r="5.6" fill={`url(#${headGradId})`} />
        <circle cx="158.5" cy="28" r="5.6" fill={`url(#${headGradId})`} />
        {/* Side-eye glossy eyes */}
        <circle cx="143.5" cy="28" r="4.1" style={{ fill: "var(--stage-frog-eye-white)" }} />
        <circle cx="158.5" cy="28" r="4.1" style={{ fill: "var(--stage-frog-eye-white)" }} />
        <circle cx="145.3" cy="28.4" r="2.2" style={{ fill: "var(--stage-frog-eye-pupil)" }} />
        <circle cx="160.3" cy="28.4" r="2.2" style={{ fill: "var(--stage-frog-eye-pupil)" }} />
        <circle cx="146" cy="27.5" r="0.75" style={{ fill: "var(--stage-frog-eye-glint)" }} />
        <circle cx="161" cy="27.5" r="0.75" style={{ fill: "var(--stage-frog-eye-glint)" }} />
        {/* Half-lidded unbothered eyelids */}
        <path
          d="M139 26.8C139.8 23.6 142.8 22.8 145.5 23.2C147 23.5 147.9 24.7 148 26.2L139 26.8Z"
          style={{
            fill: "var(--stage-frog-skin-mid)",
            stroke: "var(--stage-frog-skin-dark)",
          }}
          strokeWidth="0.6"
        />
        <path
          d="M154 26.8C154.8 23.6 157.8 22.8 160.5 23.2C162 23.5 162.9 24.7 163 26.2L154 26.8Z"
          style={{
            fill: "var(--stage-frog-skin-mid)",
            stroke: "var(--stage-frog-skin-dark)",
          }}
          strokeWidth="0.6"
        />
        {/* Rosy cheeks & subtle smirk */}
        <ellipse
          cx="140"
          cy="39.5"
          rx="2.1"
          ry="1.2"
          style={{ fill: "var(--stage-frog-cheek)" }}
          fillOpacity="0.45"
        />
        <ellipse
          cx="162"
          cy="39.5"
          rx="2.1"
          ry="1.2"
          style={{ fill: "var(--stage-frog-cheek)" }}
          fillOpacity="0.45"
        />
        <path
          d="M144 41C148.5 42.4 154.5 42.4 158.5 40.3"
          style={{ stroke: "var(--stage-frog-skin-line)" }}
          strokeWidth="1.15"
          strokeLinecap="round"
        />

        {/* Porcelain saucer */}
        <ellipse
          cx="152"
          cy="67.5"
          rx="22"
          ry="4"
          style={{
            fill: "var(--stage-tea-cup-shade)",
            stroke: "var(--stage-tea-cup-stroke)",
          }}
          strokeWidth="0.7"
        />
        <ellipse cx="152" cy="66.7" rx="16" ry="2.4" style={{ fill: "var(--stage-tea-cup-mid)" }} />

        {/* Teacup handle */}
        <path
          d="M167.5 47.5C174.5 47.5 174.5 58.5 166.5 58.5"
          style={{ stroke: "var(--stage-tea-cup-mid)" }}
          strokeWidth="2.6"
          strokeLinecap="round"
        />
        {/* Teacup body */}
        <path
          d="M136.5 44.5H167.5L165.2 59.5C164.4 64 159.2 66.8 152 66.8C144.8 66.8 139.6 64 138.8 59.5L136.5 44.5Z"
          fill={`url(#${cupGradId})`}
          style={{ stroke: "var(--stage-tea-cup-stroke)" }}
          strokeWidth="0.7"
        />
        {/* Golden tea liquid rim */}
        <ellipse
          cx="152"
          cy="44.5"
          rx="15.5"
          ry="2.8"
          style={{
            fill: "var(--stage-tea-cup-mid)",
            stroke: "var(--stage-tea-cup-stroke)",
          }}
          strokeWidth="0.6"
        />
        <ellipse
          cx="152"
          cy="44.8"
          rx="13.2"
          ry="1.8"
          style={{ fill: "var(--stage-frog-wood-mid)" }}
        />
        <ellipse
          cx="150"
          cy="44.5"
          rx="6"
          ry="0.7"
          style={{ fill: "var(--stage-bayou-rainbow-amber)" }}
          fillOpacity="0.65"
        />

        {/* Dangling tea bag string & yellow tag */}
        <path
          d="M144 45.8C143 50 144.5 54 145 57"
          style={{ stroke: "var(--stage-frog-eye-white)" }}
          strokeWidth="0.85"
        />
        <rect
          x="141.5"
          y="55.5"
          width="6.8"
          height="7.6"
          rx="1"
          style={{
            fill: "var(--stage-bayou-firefly-gold)",
            stroke: "var(--stage-tea-tag-stroke)",
          }}
          strokeWidth="0.65"
          transform="rotate(-5 144.9 59.3)"
        />
        <circle cx="144.9" cy="59.3" r="1.4" style={{ fill: "var(--stage-tea-tag-leaf)" }} />

        {/* Little green paws holding the teacup */}
        <g
          style={{
            fill: "var(--stage-frog-skin-mid)",
            stroke: "var(--stage-frog-skin-dark)",
          }}
          strokeWidth="0.6"
        >
          <ellipse cx="137.5" cy="53" rx="2.6" ry="1.6" transform="rotate(-14 137.5 53)" />
          <ellipse cx="138" cy="56.2" rx="2.4" ry="1.5" transform="rotate(-6 138 56.2)" />
          <ellipse cx="169" cy="53" rx="2.6" ry="1.6" transform="rotate(14 169 53)" />
        </g>
      </g>
    </svg>
  );
}
