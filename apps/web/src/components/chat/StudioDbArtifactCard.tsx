import type { DbDiffKind, DbTableDiff, DbTableSpec, StudioDbManifest } from "@harpia/contracts";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  Code2Icon,
  CopyIcon,
  DatabaseIcon,
  KeyRoundIcon,
  Link2Icon,
  Maximize2Icon,
  RotateCcwIcon,
  ScanIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogPopup } from "../ui/dialog";
import { Input } from "../ui/input";

const CARD_WIDTH = 264;
const HEADER_HEIGHT = 38;
const ROW_HEIGHT = 26;
const COL_GAP = 64;
const ROW_GAP = 40;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.2;

interface TablePosition {
  x: number;
  y: number;
}

interface DisplayColumn {
  readonly name: string;
  readonly dataType: string;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly nullable: boolean;
  readonly isFk: boolean;
  readonly diffKind?: DbDiffKind;
}

interface EdgeSpec {
  readonly id: string;
  readonly fromTable: string;
  readonly toTable: string;
  readonly fromColIdx: number;
  readonly toColIdx: number;
  readonly cardinality: string;
}

interface ErdController {
  readonly zoomBy: (delta: number) => void;
  readonly fitToView: () => void;
  readonly resetView: () => void;
}

function estimateCardHeight(table: DbTableSpec, diff?: DbTableDiff, changedOnly = false): number {
  let rowCount =
    diff && diff.columnDiffs.length > 0 ? diff.columnDiffs.length : table.columns.length;
  if (changedOnly && diff && diff.columnDiffs.length > 0) {
    const changedCols = diff.columnDiffs.filter((cd) => cd.kind !== "unchanged").length;
    rowCount = changedCols > 0 ? changedCols + (changedCols < rowCount ? 1 : 0) : rowCount;
  }
  return HEADER_HEIGHT + Math.max(1, rowCount) * ROW_HEIGHT + 14;
}

function computeInitialLayout(
  tables: ReadonlyArray<DbTableSpec>,
  diffByTable: ReadonlyMap<string, DbTableDiff>,
  changedOnly = false,
): Record<string, TablePosition> {
  const colsPerRow = Math.max(2, Math.min(5, Math.ceil(Math.sqrt(tables.length))));
  const positions: Record<string, TablePosition> = {};
  const colHeights = new Array<number>(colsPerRow).fill(28);

  // Place referenced hub tables first so FK edges stay short.
  const refCount = new Map<string, number>();
  for (const t of tables) {
    for (const fk of t.foreignKeys) {
      const target = fk.toTable.toLowerCase();
      refCount.set(target, (refCount.get(target) ?? 0) + 1);
    }
  }
  const sorted = [...tables].sort(
    (a, b) => (refCount.get(b.name.toLowerCase()) ?? 0) - (refCount.get(a.name.toLowerCase()) ?? 0),
  );

  for (const table of sorted) {
    let bestCol = 0;
    for (let c = 1; c < colsPerRow; c += 1) {
      if ((colHeights[c] ?? 0) < (colHeights[bestCol] ?? 0)) bestCol = c;
    }
    const x = 28 + bestCol * (CARD_WIDTH + COL_GAP);
    const y = colHeights[bestCol] ?? 28;
    positions[table.name] = { x, y };
    colHeights[bestCol] =
      y +
      estimateCardHeight(table, diffByTable.get(table.name.toLowerCase()), changedOnly) +
      ROW_GAP;
  }

  return positions;
}

function computeEdgeGeometry(
  edge: EdgeSpec,
  fromPos: TablePosition,
  toPos: TablePosition,
): {
  readonly path: string;
  readonly x1: number;
  readonly y1: number;
  readonly labelX: number;
  readonly labelY: number;
} {
  const fromLeft = fromPos.x > toPos.x + CARD_WIDTH / 2;
  const x1 = fromLeft ? fromPos.x : fromPos.x + CARD_WIDTH;
  const y1 = fromPos.y + HEADER_HEIGHT + edge.fromColIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
  const x2 = fromLeft ? toPos.x + CARD_WIDTH : toPos.x;
  const y2 = toPos.y + HEADER_HEIGHT + edge.toColIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
  const midX = (x1 + x2) / 2;
  return {
    path: `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`,
    x1,
    y1,
    labelX: midX,
    labelY: (y1 + y2) / 2 - 4,
  };
}

function diffBorderClass(kind: DbDiffKind | undefined): string {
  switch (kind) {
    case "added":
      return "border-diff-addition/70";
    case "modified":
      return "border-warning/70";
    case "removed":
      return "border-diff-deletion/70 opacity-85";
    default:
      return "border-border";
  }
}

function diffRowBgClass(kind: DbDiffKind | undefined): string {
  switch (kind) {
    case "added":
      return "bg-diff-addition/10";
    case "modified":
      return "bg-warning/10";
    case "removed":
      return "bg-diff-deletion/10 line-through opacity-75";
    default:
      return "";
  }
}

function buildDisplayColumns(
  table: DbTableSpec,
  tableDiff?: DbTableDiff,
  changedOnly = false,
): {
  readonly columns: ReadonlyArray<DisplayColumn>;
  readonly hiddenUnchanged: number;
} {
  if (tableDiff && tableDiff.columnDiffs.length > 0) {
    const all = tableDiff.columnDiffs.map((cd) => {
      const col = cd.after ?? cd.before!;
      return {
        name: col.name,
        dataType: col.dataType,
        primaryKey: col.primaryKey,
        unique: col.unique,
        nullable: col.nullable,
        isFk: col.references !== null,
        diffKind: cd.kind,
      };
    });
    if (changedOnly) {
      const changed = all.filter((c) => c.diffKind !== "unchanged");
      if (changed.length > 0) {
        return { columns: changed, hiddenUnchanged: all.length - changed.length };
      }
    }
    return { columns: all, hiddenUnchanged: 0 };
  }
  return {
    columns: table.columns.map((col) => ({
      name: col.name,
      dataType: col.dataType,
      primaryKey: col.primaryKey,
      unique: col.unique,
      nullable: col.nullable,
      isFk: col.references !== null,
    })),
    hiddenUnchanged: 0,
  };
}

/**
 * GPU-composited ERD canvas: pan, zoom, table drag, and FK edge hover run directly
 * against DOM refs coalesced on requestAnimationFrame with zero React re-renders.
 */
function ErdCanvas(props: {
  readonly heightClass: string;
  readonly visibleTables: ReadonlyArray<DbTableSpec>;
  readonly diffByTable: ReadonlyMap<string, DbTableDiff>;
  readonly changedOnly: boolean;
  readonly initialPositions: Readonly<Record<string, TablePosition>>;
  readonly onRegisterController: (ctrl: ErdController | null) => void;
  readonly onZoomDisplay: (label: string) => void;
}) {
  const {
    heightClass,
    visibleTables,
    diffByTable,
    changedOnly,
    initialPositions,
    onRegisterController,
    onZoomDisplay,
  } = props;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const cardElsRef = useRef(new Map<string, HTMLDivElement>());
  const edgeElsRef = useRef(
    new Map<
      string,
      {
        readonly group: SVGGElement;
        readonly path: SVGPathElement;
        readonly dot: SVGCircleElement;
        readonly text: SVGTextElement;
      }
    >(),
  );
  const positionsRef = useRef<Record<string, TablePosition>>({});
  const viewRef = useRef({ zoom: 1, x: 0, y: 0 });
  const rafRef = useRef<number | null>(null);
  const dragRef = useRef<
    | {
        readonly kind: "pan";
        readonly startX: number;
        readonly startY: number;
        readonly originX: number;
        readonly originY: number;
      }
    | {
        readonly kind: "table";
        readonly tableName: string;
        readonly startX: number;
        readonly startY: number;
        readonly originX: number;
        readonly originY: number;
      }
    | null
  >(null);

  const visibleNameSet = new Set(visibleTables.map((t) => t.name.toLowerCase()));
  const tableByLower = new Map(visibleTables.map((t) => [t.name.toLowerCase(), t]));

  const edges: Array<EdgeSpec> = [];
  const edgesByTable = new Map<string, Array<EdgeSpec>>();

  for (const table of visibleTables) {
    for (const fk of table.foreignKeys) {
      const targetTable = tableByLower.get(fk.toTable.toLowerCase());
      if (!targetTable || !visibleNameSet.has(targetTable.name.toLowerCase())) continue;
      const fromColIdx = Math.max(
        0,
        table.columns.findIndex((c) => c.name.toLowerCase() === fk.fromColumn.toLowerCase()),
      );
      const toColIdx = Math.max(
        0,
        targetTable.columns.findIndex((c) => c.name.toLowerCase() === fk.toColumn.toLowerCase()),
      );
      const spec: EdgeSpec = {
        id: `${table.name}.${fk.fromColumn}->${targetTable.name}.${fk.toColumn}`,
        fromTable: table.name,
        toTable: targetTable.name,
        fromColIdx,
        toColIdx,
        cardinality: fk.cardinality,
      };
      edges.push(spec);
      const fromList = edgesByTable.get(table.name) ?? [];
      fromList.push(spec);
      edgesByTable.set(table.name, fromList);
      const toList = edgesByTable.get(targetTable.name) ?? [];
      toList.push(spec);
      edgesByTable.set(targetTable.name, toList);
    }
  }

  let canvasWidth = 820;
  let canvasHeight = 460;
  for (const table of visibleTables) {
    const pos = initialPositions[table.name];
    if (!pos) continue;
    canvasWidth = Math.max(canvasWidth, pos.x + CARD_WIDTH + 80);
    canvasHeight = Math.max(
      canvasHeight,
      pos.y + estimateCardHeight(table, diffByTable.get(table.name.toLowerCase())) + 80,
    );
  }

  const applyViewToDom = () => {
    const stage = stageRef.current;
    if (!stage) return;
    const { zoom, x, y } = viewRef.current;
    stage.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
    stage.dataset.lod = zoom < 0.42 ? "compact" : "full";
    onZoomDisplay(`${Math.round(zoom * 100)}%`);
  };

  const scheduleViewPaint = () => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      applyViewToDom();
    });
  };

  const updateEdgesForTable = (tableName: string) => {
    const connected = edgesByTable.get(tableName);
    if (!connected) return;
    for (const edge of connected) {
      const dom = edgeElsRef.current.get(edge.id);
      if (!dom) continue;
      const fromPos = positionsRef.current[edge.fromTable] ?? { x: 24, y: 24 };
      const toPos = positionsRef.current[edge.toTable] ?? { x: 24, y: 24 };
      const geom = computeEdgeGeometry(edge, fromPos, toPos);
      dom.path.setAttribute("d", geom.path);
      dom.dot.setAttribute("cx", String(geom.x1));
      dom.dot.setAttribute("cy", String(geom.y1));
      dom.text.setAttribute("x", String(geom.labelX));
      dom.text.setAttribute("y", String(geom.labelY));
    }
  };

  const setTableHighlight = (tableName: string | null) => {
    for (const [edgeId, dom] of edgeElsRef.current) {
      const highlighted =
        tableName !== null &&
        (dom.group.dataset.fromTable === tableName || dom.group.dataset.toTable === tableName);
      if ((dom.group.dataset.highlighted === "true") === highlighted) continue;
      dom.group.dataset.highlighted = highlighted ? "true" : "false";
      const stroke = highlighted ? "#d9531e" : "currentColor";
      dom.path.setAttribute("stroke", stroke);
      dom.path.setAttribute("stroke-opacity", highlighted ? "0.95" : "0.28");
      dom.path.setAttribute("stroke-width", highlighted ? "2.2" : "1.4");
      dom.dot.setAttribute("fill", stroke);
      dom.dot.setAttribute("fill-opacity", highlighted ? "0.95" : "0.45");
      dom.text.setAttribute("fill", stroke);
      dom.text.setAttribute("fill-opacity", highlighted ? "1" : "0.55");
      void edgeId;
    }
  };

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- binds native non-passive wheel listener and imperative zoom/fit controller to the GPU-composited canvas
  useEffect(() => {
    const nextPositions: Record<string, TablePosition> = {};
    for (const [name, pos] of Object.entries(initialPositions)) {
      nextPositions[name] = { x: pos.x, y: pos.y };
    }
    positionsRef.current = nextPositions;

    const paintNow = () => {
      const stage = stageRef.current;
      if (!stage) return;
      const { zoom, x, y } = viewRef.current;
      stage.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${zoom})`;
      stage.dataset.lod = zoom < 0.42 ? "compact" : "full";
      onZoomDisplay(`${Math.round(zoom * 100)}%`);
    };

    const schedulePaint = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        paintNow();
      });
    };

    const fitToView = () => {
      const vp = viewportRef.current;
      if (!vp || visibleTables.length === 0) return;
      const rect = vp.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = 0;
      let maxY = 0;
      for (const t of visibleTables) {
        const pos = positionsRef.current[t.name];
        if (!pos) continue;
        minX = Math.min(minX, pos.x);
        minY = Math.min(minY, pos.y);
        maxX = Math.max(maxX, pos.x + CARD_WIDTH);
        maxY = Math.max(maxY, pos.y + estimateCardHeight(t, diffByTable.get(t.name.toLowerCase())));
      }
      if (!Number.isFinite(minX)) return;
      const contentW = Math.max(100, maxX - minX);
      const contentH = Math.max(100, maxY - minY);
      const pad = 28;
      const zoom = Math.min(
        1,
        Math.max(
          MIN_ZOOM,
          Math.min((rect.width - pad * 2) / contentW, (rect.height - pad * 2) / contentH),
        ),
      );
      const x = Math.round((rect.width - contentW * zoom) / 2 - minX * zoom);
      const y = Math.round((rect.height - contentH * zoom) / 2 - minY * zoom);
      viewRef.current = { zoom: Math.round(zoom * 100) / 100, x, y };
      paintNow();
    };

    const resetView = () => {
      for (const [name, pos] of Object.entries(initialPositions)) {
        positionsRef.current[name] = { x: pos.x, y: pos.y };
        const card = cardElsRef.current.get(name);
        if (card) card.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
      }
      for (const edge of edges) {
        const dom = edgeElsRef.current.get(edge.id);
        if (!dom) continue;
        const fromPos = positionsRef.current[edge.fromTable] ?? { x: 24, y: 24 };
        const toPos = positionsRef.current[edge.toTable] ?? { x: 24, y: 24 };
        const geom = computeEdgeGeometry(edge, fromPos, toPos);
        dom.path.setAttribute("d", geom.path);
        dom.dot.setAttribute("cx", String(geom.x1));
        dom.dot.setAttribute("cy", String(geom.y1));
        dom.text.setAttribute("x", String(geom.labelX));
        dom.text.setAttribute("y", String(geom.labelY));
      }
      viewRef.current = { zoom: 1, x: 0, y: 0 };
      paintNow();
    };

    const zoomBy = (delta: number) => {
      const vp = viewportRef.current;
      const prev = viewRef.current;
      const nextZoom = Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, Math.round((prev.zoom + delta) * 100) / 100),
      );
      if (vp) {
        const rect = vp.getBoundingClientRect();
        const cx = rect.width / 2;
        const cy = rect.height / 2;
        const ratio = nextZoom / prev.zoom;
        viewRef.current = {
          zoom: nextZoom,
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio,
        };
      } else {
        viewRef.current = { ...prev, zoom: nextZoom };
      }
      paintNow();
    };

    onRegisterController({ zoomBy, fitToView, resetView });
    paintNow();

    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const prev = viewRef.current;
      if (event.ctrlKey || event.metaKey) {
        const rect = vp.getBoundingClientRect();
        const cx = event.clientX - rect.left;
        const cy = event.clientY - rect.top;
        const factor = Math.exp(-event.deltaY * 0.0025);
        const nextZoom = Math.min(
          MAX_ZOOM,
          Math.max(MIN_ZOOM, Math.round(prev.zoom * factor * 100) / 100),
        );
        const ratio = nextZoom / prev.zoom;
        viewRef.current = {
          zoom: nextZoom,
          x: cx - (cx - prev.x) * ratio,
          y: cy - (cy - prev.y) * ratio,
        };
      } else {
        viewRef.current = {
          zoom: prev.zoom,
          x: prev.x - event.deltaX,
          y: prev.y - event.deltaY,
        };
      }
      schedulePaint();
    };

    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      vp.removeEventListener("wheel", onWheel);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      onRegisterController(null);
    };
  }, [
    initialPositions,
    visibleTables,
    diffByTable,
    edges,
    onRegisterController,
    onZoomDisplay,
    positionsRef,
    rafRef,
    viewportRef,
    cardElsRef,
    edgeElsRef,
  ]);

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (drag.kind === "pan") {
      viewRef.current = {
        zoom: viewRef.current.zoom,
        x: drag.originX + dx,
        y: drag.originY + dy,
      };
      scheduleViewPaint();
    } else {
      const nextX = Math.max(8, Math.round(drag.originX + dx / viewRef.current.zoom));
      const nextY = Math.max(8, Math.round(drag.originY + dy / viewRef.current.zoom));
      positionsRef.current[drag.tableName] = { x: nextX, y: nextY };
      const cardEl = cardElsRef.current.get(drag.tableName);
      if (cardEl) {
        cardEl.style.transform = `translate3d(${nextX}px, ${nextY}px, 0)`;
      }
      updateEdgesForTable(drag.tableName);
    }
  };

  const stopDragging = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (viewportRef.current) {
      viewportRef.current.style.cursor = "grab";
    }
  };

  return (
    <div
      ref={viewportRef}
      className={`${heightClass} relative cursor-grab overflow-hidden bg-muted/15 select-none`}
      style={{
        backgroundImage:
          "radial-gradient(circle, color-mix(in srgb, var(--foreground) 12%, transparent) 1px, transparent 1px)",
        backgroundSize: "18px 18px",
        contain: "strict",
      }}
      onPointerDown={(event) => {
        if ((event.target as HTMLElement).closest("[data-db-table-card]")) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.style.cursor = "grabbing";
        dragRef.current = {
          kind: "pan",
          startX: event.clientX,
          startY: event.clientY,
          originX: viewRef.current.x,
          originY: viewRef.current.y,
        };
      }}
      onPointerMove={handlePointerMove}
      onPointerUp={stopDragging}
      onPointerCancel={stopDragging}
    >
      <div
        ref={stageRef}
        style={{
          transform: "translate3d(0px, 0px, 0) scale(1)",
          transformOrigin: "0 0",
          width: `${canvasWidth}px`,
          height: `${canvasHeight}px`,
          willChange: "transform",
        }}
        className="relative [&[data-lod='compact']_[data-db-cols]]:hidden"
      >
        <svg
          width={canvasWidth}
          height={canvasHeight}
          className="pointer-events-none absolute inset-0"
        >
          {edges.map((edge) => {
            const fromPos = initialPositions[edge.fromTable] ?? { x: 24, y: 24 };
            const toPos = initialPositions[edge.toTable] ?? { x: 24, y: 24 };
            const geom = computeEdgeGeometry(edge, fromPos, toPos);
            return (
              <g
                key={edge.id}
                data-from-table={edge.fromTable}
                data-to-table={edge.toTable}
                data-highlighted="false"
                ref={(group) => {
                  if (!group) {
                    edgeElsRef.current.delete(edge.id);
                    return;
                  }
                  const path = group.querySelector("path");
                  const dot = group.querySelector("circle");
                  const text = group.querySelector("text");
                  if (path && dot && text) {
                    edgeElsRef.current.set(edge.id, { group, path, dot, text });
                  }
                }}
              >
                <path
                  d={geom.path}
                  fill="none"
                  stroke="currentColor"
                  strokeOpacity={0.28}
                  strokeWidth={1.4}
                />
                <circle cx={geom.x1} cy={geom.y1} r={3} fill="currentColor" fillOpacity={0.45} />
                <text
                  x={geom.labelX}
                  y={geom.labelY}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                  fillOpacity={0.55}
                >
                  {edge.cardinality}
                </text>
              </g>
            );
          })}
        </svg>

        {visibleTables.map((table) => {
          const pos = initialPositions[table.name] ?? { x: 24, y: 24 };
          const tableDiff = diffByTable.get(table.name.toLowerCase());
          const { columns: displayColumns, hiddenUnchanged } = buildDisplayColumns(
            table,
            tableDiff,
            changedOnly,
          );

          return (
            <div
              key={table.name}
              data-db-table-card="true"
              ref={(el) => {
                if (el) cardElsRef.current.set(table.name, el);
                else cardElsRef.current.delete(table.name);
              }}
              onMouseEnter={() => setTableHighlight(table.name)}
              onMouseLeave={() => setTableHighlight(null)}
              style={{
                transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
                width: `${CARD_WIDTH}px`,
                contain: "layout style paint",
              }}
              className={`absolute top-0 left-0 overflow-hidden rounded-lg border bg-card shadow-xs ${diffBorderClass(tableDiff?.kind)}`}
            >
              <div
                onPointerDown={(event) => {
                  event.stopPropagation();
                  const cur = positionsRef.current[table.name] ?? pos;
                  viewportRef.current?.setPointerCapture(event.pointerId);
                  dragRef.current = {
                    kind: "table",
                    tableName: table.name,
                    startX: event.clientX,
                    startY: event.clientY,
                    originX: cur.x,
                    originY: cur.y,
                  };
                }}
                className="flex cursor-move items-center justify-between gap-2 border-b border-border bg-muted/40 px-2.5 py-2"
              >
                <span className="truncate font-mono text-xs font-semibold text-foreground">
                  {table.name}
                </span>
                {tableDiff && tableDiff.kind !== "unchanged" ? (
                  <Badge
                    variant={
                      tableDiff.kind === "added"
                        ? "success"
                        : tableDiff.kind === "removed"
                          ? "error"
                          : "warning"
                    }
                  >
                    {tableDiff.kind === "added" ? "+" : tableDiff.kind === "removed" ? "-" : "~"}
                  </Badge>
                ) : null}
              </div>

              <div data-db-cols="true" className="divide-y divide-border/50">
                {displayColumns.map((col) => (
                  <div
                    key={col.name}
                    className={`flex items-center justify-between gap-2 px-2.5 py-1 text-2xs ${diffRowBgClass(col.diffKind)}`}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      {col.primaryKey ? (
                        <KeyRoundIcon className="size-3 shrink-0 text-warning" />
                      ) : col.isFk ? (
                        <Link2Icon className="size-3 shrink-0 text-info" />
                      ) : null}
                      <span className="truncate font-mono text-foreground">{col.name}</span>
                    </span>
                    <span className="shrink-0 font-mono text-3xs text-muted-foreground">
                      {col.dataType}
                      {col.nullable ? "?" : ""}
                    </span>
                  </div>
                ))}
                {hiddenUnchanged > 0 ? (
                  <div className="px-2.5 py-1 text-center font-mono text-3xs text-muted-foreground/75">
                    +{hiddenUnchanged} unchanged
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function StudioDbArtifactCard(props: {
  readonly manifest: StudioDbManifest;
  readonly mode?: "panel" | "inline";
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const gt = useGT();
  const { manifest, onFullscreenChange } = props;
  const isPanel = props.mode === "panel";

  const diffByTable = new Map<string, DbTableDiff>();
  if (manifest.diff) {
    for (const td of manifest.diff.tableDiffs) {
      diffByTable.set(td.name.toLowerCase(), td);
    }
  }

  // Merge after tables with any removed tables from diff so dropped tables remain visible in red!
  const allTables: Array<DbTableSpec> = [...manifest.schema.tables];
  if (manifest.diff) {
    const existingNames = new Set(allTables.map((t) => t.name.toLowerCase()));
    for (const td of manifest.diff.tableDiffs) {
      if (td.kind === "removed" && !existingNames.has(td.name.toLowerCase())) {
        allTables.push({
          name: td.name,
          schema: null,
          sourceFile: null,
          description: null,
          columns: td.columnDiffs.flatMap((c) => (c.before ? [c.before] : [])),
          foreignKeys: td.removedForeignKeys,
          indexes: td.removedIndexes,
        });
      }
    }
  }

  const [tab, setTab] = useState<"erd" | "risks" | "sql">("erd");
  const [search, setSearch] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [copiedSql, setCopiedSql] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const panelControllerRef = useRef<ErdController | null>(null);
  const dialogControllerRef = useRef<ErdController | null>(null);
  const panelZoomLabelRef = useRef<HTMLSpanElement | null>(null);
  const dialogZoomLabelRef = useRef<HTMLSpanElement | null>(null);

  const initialPositions = computeInitialLayout(allTables, diffByTable, changedOnly);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- notifies timeline scroll-pin when fullscreen dialog opens or closes
  useEffect(() => {
    if (!fullscreen) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [fullscreen, onFullscreenChange]);

  const query = search.trim().toLowerCase();
  const visibleTables = allTables.filter((table) => {
    if (changedOnly && manifest.diff) {
      const td = diffByTable.get(table.name.toLowerCase());
      if (!td || td.kind === "unchanged") return false;
    }
    if (!query) return true;
    if (table.name.toLowerCase().includes(query)) return true;
    return table.columns.some((col) => col.name.toLowerCase().includes(query));
  });

  const handleCopySql = () => {
    const sql = manifest.diff?.migrationSqlPreview ?? "";
    if (!sql) return;
    void navigator.clipboard?.writeText(sql).then(() => {
      setCopiedSql(true);
      setTimeout(() => setCopiedSql(false), 1800);
    });
  };

  const riskCount = manifest.diff?.risks.length ?? 0;
  const highRisks = manifest.diff?.risks.filter((r) => r.severity === "high").length ?? 0;

  const renderToolbar = (inDialog: boolean) => {
    const ctrlRef = inDialog ? dialogControllerRef : panelControllerRef;
    const zoomRef = inDialog ? dialogZoomLabelRef : panelZoomLabelRef;
    return (
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-background/80 px-3 py-1.5">
        <div className="inline-flex items-center rounded-md bg-muted/70 p-0.5">
          <button
            type="button"
            onClick={() => setTab("erd")}
            className={
              tab === "erd"
                ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-xs font-medium text-foreground shadow-2xs transition-colors"
                : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            }
          >
            <DatabaseIcon className="size-3" />
            <T>ERD</T>
          </button>
          {manifest.diff ? (
            <>
              <button
                type="button"
                onClick={() => setTab("risks")}
                className={
                  tab === "risks"
                    ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-xs font-medium text-foreground shadow-2xs transition-colors"
                    : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                }
              >
                <AlertTriangleIcon className="size-3" />
                {gt`Risks (${riskCount})`}
              </button>
              <button
                type="button"
                onClick={() => setTab("sql")}
                className={
                  tab === "sql"
                    ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-xs font-medium text-foreground shadow-2xs transition-colors"
                    : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                }
              >
                <Code2Icon className="size-3" />
                <T>SQL Preview</T>
              </button>
            </>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {tab === "erd" ? (
            <>
              <Input
                size="sm"
                className="w-32"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={gt`Filter tables...`}
              />
              {manifest.diff ? (
                <Button
                  size="xs"
                  variant={changedOnly ? "secondary" : "outline"}
                  onClick={() => setChangedOnly((v) => !v)}
                >
                  <T>Changed only</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Zoom out`}
                onClick={() => ctrlRef.current?.zoomBy(-0.15)}
              >
                <ZoomOutIcon className="size-3.5" />
              </Button>
              <span
                ref={zoomRef}
                className="min-w-10 text-center font-mono text-2xs text-muted-foreground"
              >
                100%
              </span>
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Zoom in`}
                onClick={() => ctrlRef.current?.zoomBy(0.15)}
              >
                <ZoomInIcon className="size-3.5" />
              </Button>
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Fit to view`}
                onClick={() => ctrlRef.current?.fitToView()}
              >
                <ScanIcon className="size-3.5" />
              </Button>
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Reset view`}
                onClick={() => ctrlRef.current?.resetView()}
              >
                <RotateCcwIcon className="size-3.5" />
              </Button>
            </>
          ) : null}

          {!inDialog ? (
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Expand DB Diagram`}
              onClick={() => setFullscreen(true)}
            >
              <Maximize2Icon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  const renderContent = (heightClass: string, inDialog: boolean) => {
    if (tab === "risks" && manifest.diff) {
      return (
        <div className={`${heightClass} overflow-y-auto p-3`}>
          {manifest.diff.risks.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              <T>No destructive or high-risk migration patterns detected.</T>
            </div>
          ) : (
            <div className="space-y-2">
              {manifest.diff.risks.map((risk, idx) => (
                <div
                  key={`${risk.code}-${risk.table}-${risk.column ?? idx}`}
                  className="rounded-lg border border-border bg-muted/20 p-2.5 text-xs"
                >
                  <div className="mb-1 flex flex-wrap items-center gap-2">
                    <Badge
                      variant={
                        risk.severity === "high"
                          ? "error"
                          : risk.severity === "medium"
                            ? "warning"
                            : "secondary"
                      }
                    >
                      {risk.severity.toUpperCase()}
                    </Badge>
                    <span className="font-mono font-semibold">{risk.code}</span>
                    <span className="font-mono text-muted-foreground">
                      {risk.column ? `${risk.table}.${risk.column}` : risk.table}
                    </span>
                  </div>
                  <p className="text-foreground">{risk.message}</p>
                  <p className="mt-1 text-muted-foreground">{risk.recommendation}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }

    if (tab === "sql" && manifest.diff) {
      return (
        <div className={`${heightClass} flex flex-col overflow-hidden p-3`}>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs text-muted-foreground">{manifest.diff.summaryMarkdown}</span>
            <Button size="xs" variant="outline" onClick={handleCopySql}>
              {copiedSql ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copiedSql ? gt`Copied` : gt`Copy SQL`}
            </Button>
          </div>
          <pre className="flex-1 overflow-auto rounded-lg border border-border bg-muted/25 p-3 font-mono text-xs text-foreground">
            {manifest.diff.migrationSqlPreview}
          </pre>
        </div>
      );
    }

    return (
      <ErdCanvas
        heightClass={heightClass}
        visibleTables={visibleTables}
        diffByTable={diffByTable}
        changedOnly={changedOnly}
        initialPositions={initialPositions}
        onRegisterController={(ctrl) => {
          if (inDialog) dialogControllerRef.current = ctrl;
          else panelControllerRef.current = ctrl;
        }}
        onZoomDisplay={(label) => {
          const target = inDialog ? dialogZoomLabelRef.current : panelZoomLabelRef.current;
          if (target) target.textContent = label;
        }}
      />
    );
  };

  return (
    <>
      <div
        className={
          isPanel
            ? "flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background"
            : "w-full min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-xs"
        }
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge variant="outline">{gt`DB Schema`}</Badge>
            <Badge variant="secondary">{manifest.sourceFormat}</Badge>
            <span className="truncate text-xs font-semibold text-foreground">{manifest.title}</span>
            {manifest.beforeRef ? (
              <span className="font-mono text-2xs text-muted-foreground">
                {manifest.beforeRef} -&gt; {manifest.afterRef ?? gt`working tree`}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">
              {allTables.length === 1 ? gt`1 table` : gt`${allTables.length} tables`}
            </Badge>
            {manifest.diff ? (
              <>
                {manifest.diff.addedTables > 0 ? (
                  <Badge variant="success">+{manifest.diff.addedTables}</Badge>
                ) : null}
                {manifest.diff.modifiedTables > 0 ? (
                  <Badge variant="warning">~{manifest.diff.modifiedTables}</Badge>
                ) : null}
                {manifest.diff.removedTables > 0 ? (
                  <Badge variant="error">-{manifest.diff.removedTables}</Badge>
                ) : null}
                {highRisks > 0 ? <Badge variant="error">{gt`${highRisks} high risk`}</Badge> : null}
              </>
            ) : null}
          </div>
        </div>

        {renderToolbar(false)}
        {renderContent(isPanel ? "min-h-0 flex-1" : "h-[440px]", false)}
      </div>

      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogPopup variant="media" showCloseButton={false} className="w-[94vw] max-w-[1440px]">
          <div className="flex h-[88vh] w-full flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-2xl">
            <div className="flex shrink-0 items-center justify-between border-b border-border bg-background px-4 py-2.5">
              <div className="flex items-center gap-2">
                <Badge variant="outline">{gt`DB Schema`}</Badge>
                <span className="text-sm font-semibold">{manifest.title}</span>
                <Badge variant="secondary">{manifest.sourceFormat}</Badge>
              </div>
              <DialogClose render={<Button size="xs" variant="ghost" aria-label={gt`Close`} />}>
                <XIcon className="size-4" />
              </DialogClose>
            </div>
            {renderToolbar(true)}
            {renderContent("min-h-0 flex-1", true)}
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}
