import type {
  DbColumnSpec,
  DbDiffKind,
  DbForeignKeySpec,
  DbTableDiff,
  DbTableSpec,
  StudioDbManifest,
} from "@harpia/contracts";
import { T, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  BotIcon,
  CheckIcon,
  Code2Icon,
  CopyIcon,
  DatabaseIcon,
  KeyRoundIcon,
  LayoutGridIcon,
  Link2Icon,
  Maximize2Icon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  ScanIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogPopup } from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { StudioTooltip } from "../collab/StudioTooltip";
import { computeLiveDbSchemaDiff, generateFullSchemaSql } from "./dbSchemaLiveDiff";
import { applySqlDdlToSchema } from "./dbSchemaSqlParser";
import {
  computeSmartSnap,
  computeTopologicalLayout,
  detectImplicitForeignKeys,
  resolveCardCollision,
  type TableRect,
} from "./erdSmartLayout";
import { StudioSqlEditor } from "./StudioSqlEditor";

export interface StudioDbOverlayPin {
  readonly pinId: string;
  readonly index: number;
  readonly tableName: string;
  readonly columnName?: string | null | undefined;
  readonly status: "open" | "resolved";
  readonly active: boolean;
}

const CARD_WIDTH = 264;
const HEADER_HEIGHT = 38;
const ROW_HEIGHT = 26;
const COL_GAP = 64;
const ROW_GAP = 40;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.2;
const SQL_SPLIT_STORAGE_KEY = "harpia.dbStudio.sqlSplitPct";
const DEFAULT_SQL_SPLIT_PCT = 42;

function readInitialSqlSplitPct(): number {
  try {
    const raw = window.localStorage.getItem(SQL_SPLIT_STORAGE_KEY);
    if (!raw) return DEFAULT_SQL_SPLIT_PCT;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 24 && parsed <= 74) return parsed;
  } catch {
    // Ignore storage read errors.
  }
  return DEFAULT_SQL_SPLIT_PCT;
}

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
  readonly fromColumn: string;
  readonly toTable: string;
  readonly toColumn: string;
  readonly fromColIdx: number;
  readonly toColIdx: number;
  readonly cardinality: string;
}

interface ErdController {
  readonly zoomBy: (delta: number) => void;
  readonly fitToView: () => void;
  readonly resetView: () => void;
  readonly tidyLayout: () => void;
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
  readonly collabTool?: "interact" | "pin" | "edit" | undefined;
  readonly collabPins?: ReadonlyArray<StudioDbOverlayPin> | undefined;
  readonly editingTableName?: string | null | undefined;
  readonly onCollabTablePin?:
    | ((target: { readonly tableName: string; readonly columnName?: string | undefined }) => void)
    | undefined;
  readonly onCollabPinSelect?: ((pinId: string) => void) | undefined;
  readonly onSelectEditTable?: ((tableName: string) => void) | undefined;
  readonly onDeleteTable?: ((tableName: string) => void) | undefined;
  readonly onConnectForeignKey?:
    | ((fromTable: string, fromColumn: string, toTable: string, toColumn: string) => void)
    | undefined;
  readonly onToggleForeignKeyCardinality?:
    | ((fromTable: string, fromColumn: string, toTable: string, toColumn: string) => void)
    | undefined;
  readonly onRemoveForeignKeyBySpec?:
    | ((fromTable: string, fromColumn: string, toTable: string, toColumn: string) => void)
    | undefined;
  readonly onRegisterController: (ctrl: ErdController | null) => void;
  readonly onZoomDisplay: (label: string) => void;
}) {
  const {
    heightClass,
    visibleTables,
    diffByTable,
    changedOnly,
    initialPositions,
    collabTool = "interact",
    collabPins = [],
    editingTableName = null,
    onCollabTablePin,
    onCollabPinSelect,
    onSelectEditTable,
    onDeleteTable,
    onConnectForeignKey,
    onToggleForeignKeyCardinality,
    onRemoveForeignKeyBySpec,
    onRegisterController,
    onZoomDisplay,
  } = props;
  const gt = useGT();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const connectWireRef = useRef<SVGPathElement | null>(null);
  const guideXRef = useRef<SVGLineElement | null>(null);
  const guideYRef = useRef<SVGLineElement | null>(null);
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
        readonly pointerId: number;
        readonly startX: number;
        readonly startY: number;
        readonly originX: number;
        readonly originY: number;
        moved: boolean;
      }
    | {
        readonly kind: "connect";
        readonly fromTable: string;
        readonly fromColumn: string;
        readonly startX: number;
        readonly startY: number;
      }
    | null
  >(null);

  const visibleNameSet = new Set(visibleTables.map((t) => t.name.toLowerCase()));
  const tableByLower = new Map(visibleTables.map((t) => [t.name.toLowerCase(), t]));
  const displayColsByLower = new Map(
    visibleTables.map((t) => [
      t.name.toLowerCase(),
      buildDisplayColumns(t, diffByTable.get(t.name.toLowerCase()), changedOnly),
    ]),
  );

  const edges: Array<EdgeSpec> = [];
  const edgesByTable = new Map<string, Array<EdgeSpec>>();

  for (const table of visibleTables) {
    const srcDisplay = displayColsByLower.get(table.name.toLowerCase())?.columns ?? [];
    for (const fk of table.foreignKeys) {
      const targetTable = tableByLower.get(fk.toTable.toLowerCase());
      if (!targetTable || !visibleNameSet.has(targetTable.name.toLowerCase())) continue;
      const dstDisplay = displayColsByLower.get(targetTable.name.toLowerCase())?.columns ?? [];
      const fromColIdx = Math.max(
        0,
        srcDisplay.findIndex((c) => c.name.toLowerCase() === fk.fromColumn.toLowerCase()),
      );
      const toColIdx = Math.max(
        0,
        dstDisplay.findIndex((c) => c.name.toLowerCase() === fk.toColumn.toLowerCase()),
      );
      const spec: EdgeSpec = {
        id: `${table.name}.${fk.fromColumn}->${targetTable.name}.${fk.toColumn}`,
        fromTable: table.name,
        fromColumn: fk.fromColumn,
        toTable: targetTable.name,
        toColumn: fk.toColumn,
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
    const connectedTables = new Set<string>();
    if (tableName !== null) {
      connectedTables.add(tableName);
      for (const edge of edgesByTable.get(tableName) ?? []) {
        connectedTables.add(edge.fromTable);
        connectedTables.add(edge.toTable);
      }
    }
    const shouldSpotlight =
      tableName !== null && visibleTables.length > 2 && connectedTables.size > 1;
    for (const [name, cardEl] of cardElsRef.current) {
      cardEl.style.opacity = shouldSpotlight && !connectedTables.has(name) ? "0.35" : "1";
    }
    for (const [edgeId, dom] of edgeElsRef.current) {
      const highlighted =
        tableName !== null &&
        (dom.group.dataset.fromTable === tableName || dom.group.dataset.toTable === tableName);
      if ((dom.group.dataset.highlighted === "true") === highlighted) continue;
      dom.group.dataset.highlighted = highlighted ? "true" : "false";
      const stroke = highlighted ? "var(--primary)" : "currentColor";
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

  const focusTable = (tableName: string) => {
    const vp = viewportRef.current;
    const pos = positionsRef.current[tableName];
    const table = visibleTables.find((t) => t.name === tableName);
    if (!vp || !pos || !table) return;
    const rect = vp.getBoundingClientRect();
    const h = estimateCardHeight(table, diffByTable.get(table.name.toLowerCase()), changedOnly);
    const zoom = Math.min(1.15, Math.max(viewRef.current.zoom, 0.95));
    const x = Math.round(rect.width / 2 - (pos.x + CARD_WIDTH / 2) * zoom);
    const y = Math.round(rect.height / 2 - (pos.y + h / 2) * zoom);
    viewRef.current = { zoom, x, y };
    applyViewToDom();
  };

  const getOtherTableRects = (excludeName: string): ReadonlyArray<TableRect> => {
    const rects: TableRect[] = [];
    for (const t of visibleTables) {
      if (t.name === excludeName) continue;
      const pos = positionsRef.current[t.name] ?? initialPositions[t.name];
      if (!pos) continue;
      const h = estimateCardHeight(t, diffByTable.get(t.name.toLowerCase()), changedOnly);
      rects.push({ name: t.name, x: pos.x, y: pos.y, w: CARD_WIDTH, h });
    }
    return rects;
  };

  const clearGuides = () => {
    if (guideXRef.current) guideXRef.current.style.display = "none";
    if (guideYRef.current) guideYRef.current.style.display = "none";
  };

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- binds native non-passive wheel listener and imperative zoom/fit controller to the GPU-composited canvas
  useEffect(() => {
    // Preserve dragged coordinates for existing tables and place newly added tables in non-overlapping slots.
    const nextPositions: Record<string, TablePosition> = {};
    const heightByName = new Map<string, number>(
      visibleTables.map((t) => [
        t.name,
        estimateCardHeight(t, diffByTable.get(t.name.toLowerCase()), changedOnly),
      ]),
    );
    const placed: Array<{ x: number; y: number; h: number }> = [];
    const newlyAdded: Array<[string, TablePosition]> = [];

    for (const [name, pos] of Object.entries(initialPositions)) {
      const existing = positionsRef.current[name];
      if (existing) {
        nextPositions[name] = { x: existing.x, y: existing.y };
        placed.push({ x: existing.x, y: existing.y, h: heightByName.get(name) ?? 160 });
      } else {
        newlyAdded.push([name, pos]);
      }
    }

    const PAD = 24;
    const overlapsAny = (x: number, y: number, h: number) =>
      placed.some(
        (other) =>
          x < other.x + CARD_WIDTH + PAD &&
          x + CARD_WIDTH + PAD > other.x &&
          y < other.y + other.h + PAD &&
          y + h + PAD > other.y,
      );

    for (const [name, candidate] of newlyAdded) {
      const h = heightByName.get(name) ?? 160;
      let x = candidate.x;
      let y = candidate.y;
      let guard = 0;
      while (overlapsAny(x, y, h) && guard < 40) {
        guard += 1;
        const blocker = placed.find(
          (other) =>
            x < other.x + CARD_WIDTH + PAD &&
            x + CARD_WIDTH + PAD > other.x &&
            y < other.y + other.h + PAD &&
            y + h + PAD > other.y,
        );
        if (!blocker) break;
        const nextY = blocker.y + blocker.h + ROW_GAP;
        if (nextY > 920) {
          x += CARD_WIDTH + COL_GAP;
          y = 28;
        } else {
          y = nextY;
        }
      }
      nextPositions[name] = { x, y };
      placed.push({ x, y, h });
    }

    positionsRef.current = nextPositions;

    // Sync DOM card transforms and SVG edges to preserved positions after React commits.
    for (const [name, pos] of Object.entries(nextPositions)) {
      const card = cardElsRef.current.get(name);
      if (card) card.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
    }
    for (const edge of edges) {
      const dom = edgeElsRef.current.get(edge.id);
      if (!dom) continue;
      const fromPos = nextPositions[edge.fromTable] ?? { x: 24, y: 24 };
      const toPos = nextPositions[edge.toTable] ?? { x: 24, y: 24 };
      const geom = computeEdgeGeometry(edge, fromPos, toPos);
      dom.path.setAttribute("d", geom.path);
      dom.dot.setAttribute("cx", String(geom.x1));
      dom.dot.setAttribute("cy", String(geom.y1));
      dom.text.setAttribute("x", String(geom.labelX));
      dom.text.setAttribute("y", String(geom.labelY));
    }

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

    const tidyLayout = () => {
      const topo = computeTopologicalLayout(visibleTables, CARD_WIDTH, COL_GAP, ROW_GAP, (t) =>
        estimateCardHeight(t, diffByTable.get(t.name.toLowerCase()), changedOnly),
      );
      for (const [name, pos] of Object.entries(topo)) {
        positionsRef.current[name] = { x: pos.x, y: pos.y };
        const card = cardElsRef.current.get(name);
        if (card) {
          card.style.transition = "transform 160ms cubic-bezier(0.23, 1, 0.32, 1)";
          card.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
          setTimeout(() => {
            card.style.transition = "";
          }, 180);
        }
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
      fitToView();
    };

    onRegisterController({ zoomBy, fitToView, resetView, tidyLayout });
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
    changedOnly,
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
    if ((event.buttons & 1) === 0) {
      stopDragging();
      return;
    }
    if (drag.kind === "connect") {
      const vp = viewportRef.current;
      const wire = connectWireRef.current;
      if (!vp || !wire) return;
      const rect = vp.getBoundingClientRect();
      const { zoom, x, y } = viewRef.current;
      const endX = (event.clientX - rect.left - x) / zoom;
      const endY = (event.clientY - rect.top - y) / zoom;
      const cpOffset = Math.max(40, Math.abs(endX - drag.startX) * 0.45);
      const sign = endX >= drag.startX ? 1 : -1;
      wire.setAttribute(
        "d",
        `M ${drag.startX} ${drag.startY} C ${drag.startX + cpOffset * sign} ${drag.startY}, ${endX - cpOffset * sign} ${endY}, ${endX} ${endY}`,
      );
      wire.style.display = "block";
      return;
    }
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
      if (event.pointerId !== drag.pointerId) return;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < 4) return;
        drag.moved = true;
        try {
          viewportRef.current?.setPointerCapture(drag.pointerId);
        } catch {
          // Pointer was released before capture could be acquired.
          stopDragging();
          return;
        }
      }
      const rawX = Math.max(12, Math.round(drag.originX + dx / viewRef.current.zoom));
      const rawY = Math.max(12, Math.round(drag.originY + dy / viewRef.current.zoom));
      const others = getOtherTableRects(drag.tableName);
      const snap = computeSmartSnap(rawX, rawY, others);
      positionsRef.current[drag.tableName] = { x: snap.x, y: snap.y };
      const cardEl = cardElsRef.current.get(drag.tableName);
      if (cardEl) {
        cardEl.style.transition = "";
        cardEl.style.transform = `translate3d(${snap.x}px, ${snap.y}px, 0)`;
      }
      if (guideXRef.current) {
        if (snap.guideX !== null) {
          guideXRef.current.setAttribute("x1", String(snap.guideX));
          guideXRef.current.setAttribute("x2", String(snap.guideX));
          guideXRef.current.style.display = "block";
        } else {
          guideXRef.current.style.display = "none";
        }
      }
      if (guideYRef.current) {
        if (snap.guideY !== null) {
          guideYRef.current.setAttribute("y1", String(snap.guideY));
          guideYRef.current.setAttribute("y2", String(snap.guideY));
          guideYRef.current.style.display = "block";
        } else {
          guideYRef.current.style.display = "none";
        }
      }
      updateEdgesForTable(drag.tableName);
    }
  };

  const stopDragging = (event?: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    clearGuides();
    if (connectWireRef.current) {
      connectWireRef.current.style.display = "none";
      connectWireRef.current.setAttribute("d", "");
    }
    if (viewportRef.current) {
      viewportRef.current.style.cursor = "grab";
    }
    if (drag.kind === "table" && drag.moved) {
      const current = positionsRef.current[drag.tableName];
      const table = visibleTables.find((t) => t.name === drag.tableName);
      if (current && table) {
        const h = estimateCardHeight(table, diffByTable.get(table.name.toLowerCase()), changedOnly);
        const others = getOtherTableRects(drag.tableName);
        const resolved = resolveCardCollision(
          { x: current.x, y: current.y, w: CARD_WIDTH, h },
          others,
        );
        if (resolved.x !== current.x || resolved.y !== current.y) {
          positionsRef.current[drag.tableName] = { x: resolved.x, y: resolved.y };
          const cardEl = cardElsRef.current.get(drag.tableName);
          if (cardEl) {
            cardEl.style.transition = "transform 140ms cubic-bezier(0.23, 1, 0.32, 1)";
            cardEl.style.transform = `translate3d(${resolved.x}px, ${resolved.y}px, 0)`;
            setTimeout(() => {
              cardEl.style.transition = "";
            }, 160);
          }
          updateEdgesForTable(drag.tableName);
        }
      }
    }
    if (drag.kind === "connect" && event && onConnectForeignKey) {
      const hitEls = document.elementsFromPoint(event.clientX, event.clientY);
      const cardEl = hitEls.find(
        (el): el is HTMLElement =>
          el instanceof HTMLElement &&
          el.hasAttribute("data-db-table-card") &&
          el.getAttribute("data-db-removed") !== "true",
      );
      const targetTable = cardEl?.getAttribute("data-db-table-name");
      if (cardEl && targetTable && targetTable.toLowerCase() !== drag.fromTable.toLowerCase()) {
        const colEl = hitEls.find(
          (el): el is HTMLElement =>
            el instanceof HTMLElement &&
            el.hasAttribute("data-db-column-name") &&
            el.getAttribute("data-db-col-removed") !== "true" &&
            cardEl.contains(el),
        );
        const targetTableSpec = visibleTables.find(
          (t) => t.name.toLowerCase() === targetTable.toLowerCase(),
        );
        const fallbackPk =
          targetTableSpec?.columns.find((c) => c.primaryKey)?.name ??
          targetTableSpec?.columns[0]?.name ??
          "id";
        const targetCol = colEl?.getAttribute("data-db-column-name") || fallbackPk;
        onConnectForeignKey(drag.fromTable, drag.fromColumn, targetTable, targetCol);
      }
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
        if (event.button !== 0) return;
        if ((event.target as HTMLElement).closest("[data-db-table-card], [data-db-edge-label]"))
          return;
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
      onPointerUp={(event) => stopDragging(event)}
      onPointerCancel={() => stopDragging()}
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
          className="pointer-events-none absolute inset-0 overflow-visible"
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
                  data-db-edge-label="true"
                  x={geom.labelX}
                  y={geom.labelY}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                  fillOpacity={collabTool === "edit" ? 0.95 : 0.55}
                  onPointerDown={(ev) => {
                    if (collabTool === "edit") ev.stopPropagation();
                  }}
                  onClick={(ev) => {
                    if (collabTool !== "edit" || !onToggleForeignKeyCardinality) return;
                    ev.stopPropagation();
                    onToggleForeignKeyCardinality(
                      edge.fromTable,
                      edge.fromColumn,
                      edge.toTable,
                      edge.toColumn,
                    );
                  }}
                  onContextMenu={(ev) => {
                    if (collabTool !== "edit" || !onRemoveForeignKeyBySpec) return;
                    ev.preventDefault();
                    ev.stopPropagation();
                    onRemoveForeignKeyBySpec(
                      edge.fromTable,
                      edge.fromColumn,
                      edge.toTable,
                      edge.toColumn,
                    );
                  }}
                  className={
                    collabTool === "edit"
                      ? "pointer-events-auto cursor-pointer font-mono font-semibold text-primary"
                      : "font-mono text-muted-foreground"
                  }
                >
                  {edge.cardinality}
                </text>
              </g>
            );
          })}
          {/* Smart alignment guides (60fps imperative SVG lines while dragging tables) */}
          <line
            ref={guideXRef}
            x1={0}
            y1={0}
            x2={0}
            y2={canvasHeight}
            stroke="var(--primary)"
            strokeWidth={1}
            strokeDasharray="4 4"
            strokeOpacity={0.75}
            style={{ display: "none" }}
          />
          <line
            ref={guideYRef}
            x1={0}
            y1={0}
            x2={canvasWidth}
            y2={0}
            stroke="var(--primary)"
            strokeWidth={1}
            strokeDasharray="4 4"
            strokeOpacity={0.75}
            style={{ display: "none" }}
          />
          {/* Live 60fps Bezier preview wire while dragging a column connector port */}
          <path
            ref={connectWireRef}
            d=""
            fill="none"
            stroke="var(--primary)"
            strokeWidth={2}
            strokeDasharray="5 4"
            style={{ display: "none" }}
          />
        </svg>

        {visibleTables.map((table) => {
          const pos = initialPositions[table.name] ?? { x: 24, y: 24 };
          const tableDiff = diffByTable.get(table.name.toLowerCase());
          const isRemovedTable = tableDiff?.kind === "removed";
          const display = displayColsByLower.get(table.name.toLowerCase()) ?? {
            columns: [],
            hiddenUnchanged: 0,
          };
          const { columns: displayColumns, hiddenUnchanged } = display;
          const tablePins = collabPins.filter(
            (p) => p.tableName.toLowerCase() === table.name.toLowerCase() && !p.columnName,
          );
          const isEditingThisTable =
            !isRemovedTable &&
            editingTableName !== null &&
            editingTableName.toLowerCase() === table.name.toLowerCase();

          return (
            <div
              key={table.name}
              data-db-table-card="true"
              data-db-table-name={table.name}
              data-db-removed={isRemovedTable ? "true" : "false"}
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
              className={`absolute top-0 left-0 overflow-hidden rounded-lg border bg-card shadow-xs ${
                isEditingThisTable
                  ? "border-primary ring-2 ring-primary/30"
                  : diffBorderClass(tableDiff?.kind)
              }`}
            >
              <div
                onPointerDown={(event) => {
                  if (
                    event.button !== 0 ||
                    collabTool === "pin" ||
                    (event.target as HTMLElement).closest("button")
                  ) {
                    event.stopPropagation();
                    return;
                  }
                  event.stopPropagation();
                  const cur = positionsRef.current[table.name] ?? pos;
                  dragRef.current = {
                    kind: "table",
                    tableName: table.name,
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startY: event.clientY,
                    originX: cur.x,
                    originY: cur.y,
                    moved: false,
                  };
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (collabTool === "edit" && !isRemovedTable && onSelectEditTable) {
                    onSelectEditTable(table.name);
                  } else {
                    focusTable(table.name);
                  }
                }}
                onClick={(event) => {
                  if (collabTool === "pin" && onCollabTablePin) {
                    event.stopPropagation();
                    onCollabTablePin({ tableName: table.name });
                  } else if (collabTool === "edit" && !isRemovedTable && onSelectEditTable) {
                    event.stopPropagation();
                    onSelectEditTable(table.name);
                  }
                }}
                className={`flex items-center justify-between gap-1.5 border-b border-border bg-muted/40 px-2.5 py-2 ${
                  collabTool === "pin"
                    ? "cursor-crosshair hover:bg-primary/15"
                    : collabTool === "edit" && !isRemovedTable
                      ? "cursor-pointer hover:bg-muted/70"
                      : "cursor-move"
                }`}
              >
                <span className="truncate font-mono text-xs font-semibold text-foreground">
                  {table.name}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {tablePins.map((pin) => (
                    <button
                      key={pin.pinId}
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onCollabPinSelect?.(pin.pinId);
                      }}
                      className={`inline-flex size-5 items-center justify-center rounded-full border text-3xs font-bold shadow-xs transition-transform duration-100 hover:scale-110 ${
                        pin.status === "resolved"
                          ? "border-border bg-muted text-muted-foreground"
                          : pin.active
                            ? "border-primary-foreground bg-primary text-primary-foreground ring-2 ring-primary/40"
                            : "border-primary-foreground bg-primary text-primary-foreground"
                      }`}
                    >
                      {pin.index}
                    </button>
                  ))}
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
                  {collabTool === "edit" && !isRemovedTable && onSelectEditTable ? (
                    <StudioTooltip text={gt`Edit columns and foreign keys`}>
                      <button
                        type="button"
                        aria-label={gt`Edit ${table.name}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onSelectEditTable(table.name);
                        }}
                        className="rounded-sm p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
                      >
                        <PencilIcon className="size-3" />
                      </button>
                    </StudioTooltip>
                  ) : null}
                  {collabTool === "edit" && !isRemovedTable && onDeleteTable ? (
                    <StudioTooltip text={gt`Remove this table from the draft`}>
                      <button
                        type="button"
                        aria-label={gt`Delete ${table.name}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onDeleteTable(table.name);
                        }}
                        className="rounded-sm p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                      >
                        <Trash2Icon className="size-3" />
                      </button>
                    </StudioTooltip>
                  ) : null}
                </div>
              </div>

              <div data-db-cols="true" className="divide-y divide-border/50">
                {displayColumns.map((col, colIdx) => {
                  const isRemovedCol = isRemovedTable || col.diffKind === "removed";
                  const colPins = collabPins.filter(
                    (p) =>
                      p.tableName.toLowerCase() === table.name.toLowerCase() &&
                      (p.columnName ?? "").toLowerCase() === col.name.toLowerCase(),
                  );
                  return (
                    <div
                      key={col.name}
                      data-db-column-name={col.name}
                      data-db-col-removed={isRemovedCol ? "true" : "false"}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        if (collabTool === "edit" && !isRemovedTable && onSelectEditTable) {
                          onSelectEditTable(table.name);
                        } else {
                          focusTable(table.name);
                        }
                      }}
                      onClick={(event) => {
                        if (collabTool === "pin" && onCollabTablePin) {
                          event.stopPropagation();
                          onCollabTablePin({ tableName: table.name, columnName: col.name });
                        } else if (collabTool === "edit" && !isRemovedTable && onSelectEditTable) {
                          event.stopPropagation();
                          onSelectEditTable(table.name);
                        }
                      }}
                      className={`flex items-center justify-between gap-2 px-2.5 py-1 text-2xs ${diffRowBgClass(col.diffKind)} ${
                        collabTool === "pin"
                          ? "cursor-crosshair hover:bg-primary/15"
                          : collabTool === "edit" && !isRemovedTable
                            ? "cursor-pointer hover:bg-muted/40"
                            : ""
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1">
                        {col.primaryKey ? (
                          <KeyRoundIcon className="size-3 shrink-0 text-warning" />
                        ) : col.isFk ? (
                          <Link2Icon className="size-3 shrink-0 text-info" />
                        ) : null}
                        <span className="truncate font-mono text-foreground">{col.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1 font-mono text-3xs text-muted-foreground">
                        <span>
                          {col.dataType}
                          {col.nullable ? "?" : ""}
                        </span>
                        {colPins.map((pin) => (
                          <button
                            key={pin.pinId}
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              onCollabPinSelect?.(pin.pinId);
                            }}
                            className={`inline-flex size-4 items-center justify-center rounded-full text-3xs font-bold ${
                              pin.status === "resolved"
                                ? "bg-muted text-muted-foreground"
                                : "bg-primary text-primary-foreground"
                            }`}
                          >
                            {pin.index}
                          </button>
                        ))}
                        {collabTool === "edit" && !isRemovedCol && onConnectForeignKey ? (
                          <StudioTooltip text={gt`Drag onto another table to link a foreign key`}>
                            <button
                              type="button"
                              aria-label={gt`Drag to link ${table.name}.${col.name}`}
                              onPointerDown={(ev) => {
                                if (ev.button !== 0) return;
                                ev.stopPropagation();
                                const cur = positionsRef.current[table.name] ?? pos;
                                const startX = cur.x + CARD_WIDTH;
                                const startY =
                                  cur.y + HEADER_HEIGHT + colIdx * ROW_HEIGHT + ROW_HEIGHT / 2;
                                viewportRef.current?.setPointerCapture(ev.pointerId);
                                if (viewportRef.current) {
                                  viewportRef.current.style.cursor = "crosshair";
                                }
                                dragRef.current = {
                                  kind: "connect",
                                  fromTable: table.name,
                                  fromColumn: col.name,
                                  startX,
                                  startY,
                                };
                              }}
                              onClick={(ev) => ev.stopPropagation()}
                              className="ml-0.5 inline-flex size-3 shrink-0 cursor-crosshair items-center justify-center rounded-full border border-primary/80 bg-background transition-transform duration-100 hover:scale-125 hover:bg-primary"
                            />
                          </StudioTooltip>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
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
  readonly toolbarLeftExtra?: ReactNode;
  readonly headerExtra?: ReactNode;
  readonly collabTool?: "interact" | "pin" | "edit" | undefined;
  readonly collabPins?: ReadonlyArray<StudioDbOverlayPin> | undefined;
  readonly onCollabTablePin?:
    | ((target: { readonly tableName: string; readonly columnName?: string | undefined }) => void)
    | undefined;
  readonly onCollabPinSelect?: ((pinId: string) => void) | undefined;
  readonly onPublishRevision?:
    | ((nextManifest: StudioDbManifest, summary: string) => Promise<void>)
    | undefined;
  readonly onSendDiffToAgent?:
    | ((prompt: string, nextManifest: StudioDbManifest) => void | Promise<void>)
    | undefined;
}) {
  const gt = useGT();
  const {
    manifest,
    onFullscreenChange,
    toolbarLeftExtra,
    headerExtra,
    collabTool = "interact",
    collabPins,
    onCollabTablePin,
    onCollabPinSelect,
    onPublishRevision,
    onSendDiffToAgent,
  } = props;
  const isPanel = props.mode === "panel";

  const [showErd, setShowErd] = useState(true);
  const [showSql, setShowSql] = useState(false);
  const [showRisks, setShowRisks] = useState(false);
  const [search, setSearch] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [copiedSql, setCopiedSql] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  // Collaborative Schema Editor state (live diff/risks/SQL)
  const [draftTables, setDraftTables] = useState<ReadonlyArray<DbTableSpec> | null>(null);
  const [sqlMode, setSqlMode] = useState<"schema" | "migration">("schema");
  const [sqlDraft, setSqlDraft] = useState<string | null>(null);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [sqlSplitPct, setSqlSplitPct] = useState<number>(readInitialSqlSplitPct);
  const [isResizingSqlSplit, setIsResizingSqlSplit] = useState(false);
  const [editingTableName, setEditingTableName] = useState<string | null>(null);
  const [publishingDraft, setPublishingDraft] = useState(false);
  const [sendingToAgent, setSendingToAgent] = useState(false);
  const [newFkFromCol, setNewFkFromCol] = useState("");
  const [newFkToTable, setNewFkToTable] = useState("");
  const [newFkToCol, setNewFkToCol] = useState("id");
  const [newFkCard, setNewFkCard] = useState<"1:N" | "1:1">("1:N");

  const panelControllerRef = useRef<ErdController | null>(null);
  const dialogControllerRef = useRef<ErdController | null>(null);
  const panelZoomLabelRef = useRef<HTMLSpanElement | null>(null);
  const dialogZoomLabelRef = useRef<HTMLSpanElement | null>(null);
  const panelSplitRef = useRef<HTMLDivElement | null>(null);
  const dialogSplitRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line harpia/no-unreasoned-state-sync -- notifies timeline scroll-pin when fullscreen dialog opens or closes
  useEffect(() => {
    if (!fullscreen) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [fullscreen, onFullscreenChange]);

  const effectiveSchema =
    draftTables !== null ? { ...manifest.schema, tables: [...draftTables] } : manifest.schema;
  const effectiveDiff =
    draftTables !== null
      ? computeLiveDbSchemaDiff(manifest.schema, effectiveSchema)
      : manifest.diff;
  const effectiveManifest: StudioDbManifest =
    draftTables !== null
      ? {
          ...manifest,
          revision: manifest.revision + 1,
          schema: effectiveSchema,
          diff: effectiveDiff,
        }
      : manifest;

  const diffByTable = new Map<string, DbTableDiff>();
  if (effectiveDiff) {
    for (const td of effectiveDiff.tableDiffs) {
      diffByTable.set(td.name.toLowerCase(), td);
    }
  }

  // Merge after tables with any removed tables from diff so dropped tables remain visible in red!
  const allTables: Array<DbTableSpec> = [...effectiveSchema.tables];
  if (effectiveDiff) {
    const existingNames = new Set(allTables.map((t) => t.name.toLowerCase()));
    for (const td of effectiveDiff.tableDiffs) {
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

  const initialPositions = computeInitialLayout(allTables, diffByTable, changedOnly);

  const query = search.trim().toLowerCase();
  const visibleTables = allTables.filter((table) => {
    if (changedOnly && effectiveDiff) {
      const td = diffByTable.get(table.name.toLowerCase());
      if (!td || td.kind === "unchanged") return false;
    }
    if (!query) return true;
    if (table.name.toLowerCase().includes(query)) return true;
    return table.columns.some((col) => col.name.toLowerCase().includes(query));
  });

  const mutateDraft = (
    updater: (tables: ReadonlyArray<DbTableSpec>) => ReadonlyArray<DbTableSpec>,
  ) => {
    setSqlDraft(null);
    setSqlError(null);
    setDraftTables((prev) => updater(prev ?? manifest.schema.tables));
  };

  const effectiveSqlMode = sqlMode === "migration" && !effectiveDiff ? "schema" : sqlMode;

  const handleSqlChange = (nextSql: string) => {
    setSqlDraft(nextSql);
    const nonCommentLines = nextSql
      .split("\n")
      .map((line) => line.replace(/--.*$/, "").trim())
      .filter(Boolean);
    if (nonCommentLines.length === 0) {
      setSqlError(null);
      setDraftTables(effectiveSqlMode === "schema" ? [] : null);
      return;
    }
    const baseForParse =
      effectiveSqlMode === "schema" ? { ...manifest.schema, tables: [] } : manifest.schema;
    const result = applySqlDdlToSchema(baseForParse, nextSql);
    if (result.ok) {
      setSqlError(null);
      setDraftTables(result.tables);
    } else {
      setSqlError(result.error);
    }
  };

  const handleAddTable = () => {
    const base = draftTables ?? manifest.schema.tables;
    let suffix = 1;
    while (base.some((t) => t.name.toLowerCase() === `new_table_${suffix}`)) {
      suffix += 1;
    }
    const name = `new_table_${suffix}`;
    const newTable: DbTableSpec = {
      name,
      schema: null,
      sourceFile: null,
      description: null,
      columns: [
        {
          name: "id",
          dataType: "uuid",
          nullable: false,
          primaryKey: true,
          unique: true,
          defaultValue: "gen_random_uuid()",
          references: null,
          comment: null,
        },
        {
          name: "created_at",
          dataType: "timestamptz",
          nullable: false,
          primaryKey: false,
          unique: false,
          defaultValue: "now()",
          references: null,
          comment: null,
        },
      ],
      foreignKeys: [],
      indexes: [],
    };
    mutateDraft((tables) => [...tables, newTable]);
    selectEditingTable(name);
  };

  const selectEditingTable = (nextName: string | null) => {
    setEditingTableName(nextName);
    setNewFkFromCol("");
    setNewFkToTable("");
    setNewFkToCol("id");
  };

  const handleDeleteTable = (tableName: string) => {
    const targetLower = tableName.toLowerCase();
    mutateDraft((tables) =>
      tables
        .filter((t) => t.name.toLowerCase() !== targetLower)
        .map((t) => {
          const nextFks = t.foreignKeys.filter((fk) => fk.toTable.toLowerCase() !== targetLower);
          if (nextFks.length === t.foreignKeys.length) return t;
          return {
            ...t,
            foreignKeys: nextFks,
            columns: t.columns.map((c) => {
              const stillHasFk = nextFks.some(
                (fk) => fk.fromColumn.toLowerCase() === c.name.toLowerCase(),
              );
              const refMatchesDeleted =
                c.references !== null && c.references.toLowerCase().startsWith(`${targetLower}.`);
              return refMatchesDeleted && !stillHasFk ? { ...c, references: null } : c;
            }),
          };
        }),
    );
    if (editingTableName?.toLowerCase() === targetLower) {
      selectEditingTable(null);
    }
  };

  const handleRenameTable = (oldName: string, nextNameRaw: string) => {
    const nextName = nextNameRaw.trim().replace(/\s+/g, "_");
    if (!nextName) return;
    const oldLower = oldName.toLowerCase();
    const nextLower = nextName.toLowerCase();
    const currentTables = draftTables ?? manifest.schema.tables;
    if (nextLower !== oldLower && currentTables.some((t) => t.name.toLowerCase() === nextLower)) {
      return;
    }
    mutateDraft((tables) =>
      tables.map((t) => {
        const nextFks = t.foreignKeys.map((fk) =>
          fk.toTable.toLowerCase() === oldLower ? { ...fk, toTable: nextName } : fk,
        );
        const nextCols = t.columns.map((c) => {
          if (c.references && c.references.toLowerCase().startsWith(`${oldLower}.`)) {
            const targetCol = c.references.slice(oldName.length + 1);
            return { ...c, references: `${nextName}.${targetCol}` };
          }
          return c;
        });
        return t.name.toLowerCase() === oldLower
          ? { ...t, name: nextName, columns: nextCols, foreignKeys: nextFks }
          : { ...t, columns: nextCols, foreignKeys: nextFks };
      }),
    );
    setEditingTableName(nextName);
  };

  const handleUpdateColumn = (
    tableName: string,
    colIndex: number,
    patch: Partial<DbColumnSpec>,
  ) => {
    const tableLower = tableName.toLowerCase();
    mutateDraft((tables) => {
      const targetTable = tables.find((t) => t.name.toLowerCase() === tableLower);
      const oldCol = targetTable?.columns[colIndex];
      if (!targetTable || !oldCol) return tables;
      const renamedTo = patch.name?.trim().replace(/\s+/g, "_");
      if (renamedTo !== undefined) {
        if (!renamedTo) return tables;
        if (
          renamedTo.toLowerCase() !== oldCol.name.toLowerCase() &&
          targetTable.columns.some(
            (c, i) => i !== colIndex && c.name.toLowerCase() === renamedTo.toLowerCase(),
          )
        ) {
          return tables;
        }
      }
      const oldColLower = oldCol.name.toLowerCase();
      const didRename = renamedTo !== undefined && renamedTo !== oldCol.name;
      const effectivePatch = renamedTo !== undefined ? { ...patch, name: renamedTo } : patch;
      return tables.map((t) => {
        if (t.name.toLowerCase() === tableLower) {
          const nextCols = t.columns.map((c, idx) => {
            const base = idx === colIndex ? { ...c, ...effectivePatch } : c;
            if (didRename && base.references?.toLowerCase() === `${tableLower}.${oldColLower}`) {
              return { ...base, references: `${targetTable.name}.${renamedTo}` };
            }
            return base;
          });
          const nextFks = didRename
            ? t.foreignKeys.map((fk) => ({
                ...fk,
                fromColumn: fk.fromColumn.toLowerCase() === oldColLower ? renamedTo : fk.fromColumn,
                toColumn:
                  fk.toTable.toLowerCase() === tableLower &&
                  fk.toColumn.toLowerCase() === oldColLower
                    ? renamedTo
                    : fk.toColumn,
              }))
            : t.foreignKeys;
          return { ...t, columns: nextCols, foreignKeys: nextFks };
        }
        if (didRename) {
          const nextFks = t.foreignKeys.map((fk) =>
            fk.toTable.toLowerCase() === tableLower && fk.toColumn.toLowerCase() === oldColLower
              ? { ...fk, toColumn: renamedTo }
              : fk,
          );
          const nextCols = t.columns.map((c) =>
            c.references?.toLowerCase() === `${tableLower}.${oldColLower}`
              ? { ...c, references: `${targetTable.name}.${renamedTo}` }
              : c,
          );
          return { ...t, columns: nextCols, foreignKeys: nextFks };
        }
        return t;
      });
    });
  };

  const handleAddColumn = (tableName: string) => {
    mutateDraft((tables) =>
      tables.map((t) => {
        if (t.name.toLowerCase() !== tableName.toLowerCase()) return t;
        let idx = t.columns.length + 1;
        while (t.columns.some((c) => c.name.toLowerCase() === `column_${idx}`)) idx += 1;
        return {
          ...t,
          columns: [
            ...t.columns,
            {
              name: `column_${idx}`,
              dataType: "text",
              nullable: true,
              primaryKey: false,
              unique: false,
              defaultValue: null,
              references: null,
              comment: null,
            },
          ],
        };
      }),
    );
  };

  const handleDeleteColumn = (tableName: string, colIndex: number) => {
    const tableLower = tableName.toLowerCase();
    mutateDraft((tables) => {
      const targetTable = tables.find((t) => t.name.toLowerCase() === tableLower);
      const removed = targetTable?.columns[colIndex];
      if (!targetTable || !removed) return tables;
      const removedLower = removed.name.toLowerCase();
      return tables.map((t) => {
        if (t.name.toLowerCase() === tableLower) {
          const nextFks = t.foreignKeys.filter(
            (fk) =>
              fk.fromColumn.toLowerCase() !== removedLower &&
              !(
                fk.toTable.toLowerCase() === tableLower &&
                fk.toColumn.toLowerCase() === removedLower
              ),
          );
          return {
            ...t,
            columns: t.columns
              .filter((_, idx) => idx !== colIndex)
              .map((c) => {
                const stillHasFk = nextFks.some(
                  (fk) => fk.fromColumn.toLowerCase() === c.name.toLowerCase(),
                );
                return c.references?.toLowerCase() === `${tableLower}.${removedLower}` &&
                  !stillHasFk
                  ? { ...c, references: null }
                  : c;
              }),
            foreignKeys: nextFks,
          };
        }
        const nextFks = t.foreignKeys.filter(
          (fk) =>
            !(
              fk.toTable.toLowerCase() === tableLower && fk.toColumn.toLowerCase() === removedLower
            ),
        );
        if (nextFks.length === t.foreignKeys.length) return t;
        return {
          ...t,
          foreignKeys: nextFks,
          columns: t.columns.map((c) => {
            const stillHasFk = nextFks.some(
              (fk) => fk.fromColumn.toLowerCase() === c.name.toLowerCase(),
            );
            return c.references?.toLowerCase() === `${tableLower}.${removedLower}` && !stillHasFk
              ? { ...c, references: null }
              : c;
          }),
        };
      });
    });
  };

  const handleConnectForeignKey = (
    fromTable: string,
    fromColumn: string,
    toTable: string,
    toColumn: string,
    cardinality: "1:N" | "1:1" = "1:N",
  ) => {
    const fromLower = fromTable.toLowerCase();
    const toLower = toTable.toLowerCase();
    if (fromLower === toLower) return;
    mutateDraft((tables) => {
      const src = tables.find((t) => t.name.toLowerCase() === fromLower);
      const dst = tables.find((t) => t.name.toLowerCase() === toLower);
      if (
        !src ||
        !dst ||
        !src.columns.some((c) => c.name.toLowerCase() === fromColumn.toLowerCase()) ||
        !dst.columns.some((c) => c.name.toLowerCase() === toColumn.toLowerCase())
      ) {
        return tables;
      }
      return tables.map((t) => {
        if (t.name.toLowerCase() !== fromLower) return t;
        const alreadyExists = t.foreignKeys.some(
          (f) =>
            f.fromColumn.toLowerCase() === fromColumn.toLowerCase() &&
            f.toTable.toLowerCase() === toLower &&
            f.toColumn.toLowerCase() === toColumn.toLowerCase(),
        );
        if (alreadyExists) return t;
        const fk: DbForeignKeySpec = {
          name: `fk_${src.name}_${fromColumn}_${dst.name}`.toLowerCase(),
          fromColumn,
          toTable: dst.name,
          toColumn,
          onDelete: null,
          cardinality,
        };
        return {
          ...t,
          columns: t.columns.map((c) =>
            c.name.toLowerCase() === fromColumn.toLowerCase()
              ? { ...c, references: `${dst.name}.${toColumn}` }
              : c,
          ),
          foreignKeys: [...t.foreignKeys, fk],
        };
      });
    });
  };

  const handleAddForeignKey = (tableName: string) => {
    if (!newFkFromCol.trim() || !newFkToTable.trim() || !newFkToCol.trim()) return;
    handleConnectForeignKey(
      tableName,
      newFkFromCol.trim(),
      newFkToTable.trim(),
      newFkToCol.trim(),
      newFkCard,
    );
    setNewFkFromCol("");
  };

  const handleToggleForeignKeyCardinality = (
    fromTable: string,
    fromColumn: string,
    toTable: string,
    toColumn: string,
  ) => {
    mutateDraft((tables) =>
      tables.map((t) => {
        if (t.name.toLowerCase() !== fromTable.toLowerCase()) return t;
        return {
          ...t,
          foreignKeys: t.foreignKeys.map((f) =>
            f.fromColumn.toLowerCase() === fromColumn.toLowerCase() &&
            f.toTable.toLowerCase() === toTable.toLowerCase() &&
            f.toColumn.toLowerCase() === toColumn.toLowerCase()
              ? { ...f, cardinality: f.cardinality === "1:N" ? "1:1" : "1:N" }
              : f,
          ),
        };
      }),
    );
  };

  const handleRemoveForeignKeyBySpec = (
    fromTable: string,
    fromColumn: string,
    toTable: string,
    toColumn: string,
  ) => {
    mutateDraft((tables) =>
      tables.map((t) => {
        if (t.name.toLowerCase() !== fromTable.toLowerCase()) return t;
        const nextFks = t.foreignKeys.filter(
          (f) =>
            !(
              f.fromColumn.toLowerCase() === fromColumn.toLowerCase() &&
              f.toTable.toLowerCase() === toTable.toLowerCase() &&
              f.toColumn.toLowerCase() === toColumn.toLowerCase()
            ),
        );
        return {
          ...t,
          foreignKeys: nextFks,
          columns: t.columns.map((c) =>
            c.name.toLowerCase() === fromColumn.toLowerCase() &&
            !nextFks.some((f) => f.fromColumn.toLowerCase() === c.name.toLowerCase())
              ? { ...c, references: null }
              : c,
          ),
        };
      }),
    );
  };

  const handleDeleteForeignKey = (tableName: string, fkIdx: number) => {
    mutateDraft((tables) =>
      tables.map((t) => {
        if (t.name.toLowerCase() !== tableName.toLowerCase()) return t;
        const removed = t.foreignKeys[fkIdx];
        const nextFks = t.foreignKeys.filter((_, idx) => idx !== fkIdx);
        return {
          ...t,
          foreignKeys: nextFks,
          columns: removed
            ? t.columns.map((c) =>
                c.name.toLowerCase() === removed.fromColumn.toLowerCase() &&
                !nextFks.some((f) => f.fromColumn.toLowerCase() === c.name.toLowerCase())
                  ? { ...c, references: null }
                  : c,
              )
            : t.columns,
        };
      }),
    );
  };

  const handlePublishDraft = async () => {
    if (!onPublishRevision || draftTables === null || publishingDraft) return;
    setPublishingDraft(true);
    let ok = false;
    try {
      await onPublishRevision(
        { ...effectiveManifest, createdAt: new Date().toISOString() },
        effectiveDiff?.summaryMarkdown ?? "Updated database schema",
      );
      ok = true;
    } catch {
      ok = false;
    }
    setPublishingDraft(false);
    if (ok) {
      setDraftTables(null);
      setSqlDraft(null);
      setSqlError(null);
      selectEditingTable(null);
    }
  };

  const handleSendDraftToAgent = async () => {
    if (!onSendDiffToAgent || !effectiveDiff || sendingToAgent) return;
    const prompt = [
      `Apply the following database schema changes for "${manifest.title}" (${manifest.sourceFormat}):`,
      "",
      effectiveDiff.summaryMarkdown,
      "",
      "```sql",
      effectiveDiff.migrationSqlPreview,
      "```",
    ].join("\n");
    const nextManifest: StudioDbManifest = {
      ...effectiveManifest,
      diff: null,
      createdAt: new Date().toISOString(),
    };
    setSendingToAgent(true);
    let ok = false;
    try {
      await onSendDiffToAgent(prompt, nextManifest);
      ok = true;
    } catch {
      ok = false;
    }
    setSendingToAgent(false);
    if (ok && !onPublishRevision) {
      setDraftTables(null);
      setSqlDraft(null);
      setSqlError(null);
      selectEditingTable(null);
    }
  };

  const fullSchemaSql = generateFullSchemaSql(effectiveSchema.tables);
  const displayedSql =
    sqlDraft ??
    (effectiveSqlMode === "migration" ? (effectiveDiff?.migrationSqlPreview ?? "") : fullSchemaSql);

  const handleCopySql = () => {
    if (!displayedSql || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(displayedSql)
      .then(() => {
        setCopiedSql(true);
        setTimeout(() => setCopiedSql(false), 1800);
      })
      .catch(() => {});
  };

  const riskCount = effectiveDiff?.risks.length ?? 0;
  const highRisks = effectiveDiff?.risks.filter((r) => r.severity === "high").length ?? 0;
  const editingTable =
    editingTableName !== null
      ? (effectiveSchema.tables.find(
          (t) => t.name.toLowerCase() === editingTableName.toLowerCase(),
        ) ?? null)
      : null;

  const isSplitView = showErd && showSql;

  const toggleErd = () => {
    if (showErd && !showSql) return;
    setShowErd((prev) => !prev);
  };

  const toggleSql = () => {
    if (showSql && !showErd) return;
    setShowSql((prev) => !prev);
  };

  const renderToolbar = (inDialog: boolean) => (
    <div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-border bg-muted/15 px-3">
      <div className="flex shrink-0 items-center gap-2">
        {!inDialog && toolbarLeftExtra ? toolbarLeftExtra : null}

        <div className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-muted/70 p-0.5">
          <StudioTooltip
            text={
              showErd && showSql
                ? gt`Hide the diagram and keep SQL full width`
                : showErd
                  ? gt`Diagram is active. Click SQL to open split view.`
                  : gt`Show the visual diagram alongside SQL`
            }
          >
            <button
              type="button"
              aria-pressed={showErd}
              onClick={toggleErd}
              className={
                showErd
                  ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-[background-color,color,box-shadow] duration-150 ease-out"
                  : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-[background-color,color] duration-150 ease-out hover:text-foreground"
              }
            >
              <DatabaseIcon className="size-3" />
              <T>ERD</T>
            </button>
          </StudioTooltip>
          <StudioTooltip
            text={
              showSql && showErd
                ? gt`Hide SQL and keep the diagram full width`
                : showSql
                  ? gt`SQL editor is active. Click ERD to open split view.`
                  : gt`Open live SQL editor alongside the diagram`
            }
          >
            <button
              type="button"
              aria-pressed={showSql}
              onClick={toggleSql}
              className={
                showSql
                  ? "inline-flex items-center gap-1 rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-[background-color,color,box-shadow] duration-150 ease-out"
                  : "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-[background-color,color] duration-150 ease-out hover:text-foreground"
              }
            >
              <Code2Icon className="size-3" />
              <T>SQL</T>
            </button>
          </StudioTooltip>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {effectiveDiff ? (
          <StudioTooltip
            text={
              riskCount > 0
                ? gt`Inspect migration risks without leaving the diagram or SQL`
                : gt`No migration risks detected in this diff`
            }
          >
            <Button
              size="xs"
              variant={showRisks ? "secondary" : "ghost"}
              aria-pressed={showRisks}
              onClick={() => setShowRisks((v) => !v)}
            >
              <AlertTriangleIcon
                className={`size-3.5 ${
                  highRisks > 0
                    ? "text-destructive"
                    : riskCount > 0
                      ? "text-warning"
                      : "text-muted-foreground"
                }`}
              />
              {riskCount > 0 ? (
                <span
                  className={
                    highRisks > 0
                      ? "font-mono text-2xs font-semibold text-destructive"
                      : "font-mono text-2xs font-semibold text-warning"
                  }
                >
                  {riskCount}
                </span>
              ) : null}
            </Button>
          </StudioTooltip>
        ) : null}

        {!inDialog ? headerExtra : null}

        {!inDialog ? (
          <StudioTooltip text={gt`Open database diagram in full screen`}>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Expand DB Diagram`}
              onClick={() => setFullscreen(true)}
            >
              <Maximize2Icon className="size-3.5" />
            </Button>
          </StudioTooltip>
        ) : null}
      </div>
    </div>
  );

  const renderDraftBar = () =>
    draftTables !== null ? (
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-primary/30 bg-primary/10 px-3 py-1.5 text-2xs">
        <div className="flex items-center gap-1.5">
          <span className="font-semibold text-foreground">
            <T>Unsaved schema draft</T>
          </span>
          {effectiveDiff ? (
            <>
              {effectiveDiff.addedTables > 0 ? (
                <Badge variant="success" size="sm">
                  +{effectiveDiff.addedTables}
                </Badge>
              ) : null}
              {effectiveDiff.modifiedTables > 0 ? (
                <Badge variant="warning" size="sm">
                  ~{effectiveDiff.modifiedTables}
                </Badge>
              ) : null}
              {effectiveDiff.removedTables > 0 ? (
                <Badge variant="error" size="sm">
                  -{effectiveDiff.removedTables}
                </Badge>
              ) : null}
            </>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setDraftTables(null);
              setSqlDraft(null);
              setSqlError(null);
              selectEditingTable(null);
              if (!manifest.diff) setShowRisks(false);
            }}
          >
            <T>Discard</T>
          </Button>
          {onSendDiffToAgent && effectiveDiff ? (
            <Button
              size="xs"
              variant={onPublishRevision ? "outline" : "default"}
              disabled={sendingToAgent}
              onClick={() => void handleSendDraftToAgent()}
            >
              <BotIcon className={`size-3 ${onPublishRevision ? "text-primary" : ""}`} />
              {sendingToAgent ? <T>Sending...</T> : <T>Send to Agent</T>}
            </Button>
          ) : null}
          {onPublishRevision ? (
            <Button size="xs" disabled={publishingDraft} onClick={() => void handlePublishDraft()}>
              <UploadIcon className="size-3" />
              <T>Publish Revision</T>
            </Button>
          ) : null}
        </div>
      </div>
    ) : null;

  const renderTableEditorDrawer = () =>
    collabTool === "edit" && editingTable ? (
      <div className="max-h-72 shrink-0 overflow-y-auto border-t border-border bg-card p-3 text-xs transition-[opacity,transform] duration-150 ease-out starting:opacity-0">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Badge variant="outline" size="sm">
              <T>Table</T>
            </Badge>
            <Input
              size="sm"
              className="max-w-52"
              defaultValue={editingTable.name}
              key={editingTable.name}
              onBlur={(e) => {
                const candidate = e.target.value.trim().replace(/\s+/g, "_");
                const isDup =
                  candidate.toLowerCase() !== editingTable.name.toLowerCase() &&
                  effectiveSchema.tables.some(
                    (t) => t.name.toLowerCase() === candidate.toLowerCase(),
                  );
                if (!candidate || isDup) {
                  e.currentTarget.value = editingTable.name;
                  return;
                }
                if (candidate !== editingTable.name) {
                  handleRenameTable(editingTable.name, candidate);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
            />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => handleAddColumn(editingTable.name)}>
              <PlusIcon className="size-3" />
              <T>Column</T>
            </Button>
            <Button
              size="xs"
              variant="destructive"
              onClick={() => handleDeleteTable(editingTable.name)}
            >
              <Trash2Icon className="size-3" />
            </Button>
            <Button size="xs" variant="secondary" onClick={() => selectEditingTable(null)}>
              <T>Done</T>
            </Button>
          </div>
        </div>

        <div className="space-y-1.5">
          {editingTable.columns.map((col, idx) => (
            <div
              key={`${editingTable.name}-${col.name}`}
              className="flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-background/60 px-2 py-1"
            >
              <Input
                size="sm"
                className="min-w-28 flex-1"
                defaultValue={col.name}
                onBlur={(e) => {
                  const next = e.target.value.trim().replace(/\s+/g, "_");
                  const isDup =
                    next.toLowerCase() !== col.name.toLowerCase() &&
                    editingTable.columns.some(
                      (c, i) => i !== idx && c.name.toLowerCase() === next.toLowerCase(),
                    );
                  if (!next || isDup) {
                    e.currentTarget.value = col.name;
                    return;
                  }
                  if (next !== col.name) {
                    handleUpdateColumn(editingTable.name, idx, { name: next });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                placeholder={gt`column_name`}
              />
              <Input
                size="sm"
                className="w-28"
                value={col.dataType}
                onChange={(e) =>
                  handleUpdateColumn(editingTable.name, idx, { dataType: e.target.value })
                }
                placeholder={gt`text`}
              />
              <StudioTooltip text={gt`Primary key (uniquely identifies each row)`} side="top">
                <Button
                  size="xs"
                  variant={col.primaryKey ? "secondary" : "ghost"}
                  onClick={() =>
                    handleUpdateColumn(editingTable.name, idx, {
                      primaryKey: !col.primaryKey,
                      nullable: !col.primaryKey ? false : col.nullable,
                    })
                  }
                >
                  PK
                </Button>
              </StudioTooltip>
              <StudioTooltip text={gt`Allow empty (NULL) values in this column`} side="top">
                <Button
                  size="xs"
                  variant={col.nullable ? "secondary" : "ghost"}
                  disabled={col.primaryKey}
                  onClick={() => {
                    if (col.primaryKey) return;
                    handleUpdateColumn(editingTable.name, idx, { nullable: !col.nullable });
                  }}
                >
                  NULL
                </Button>
              </StudioTooltip>
              <StudioTooltip text={gt`Unique (no duplicate values allowed)`} side="top">
                <Button
                  size="xs"
                  variant={col.unique ? "secondary" : "ghost"}
                  onClick={() =>
                    handleUpdateColumn(editingTable.name, idx, { unique: !col.unique })
                  }
                >
                  UQ
                </Button>
              </StudioTooltip>
              <Input
                size="sm"
                className="min-w-28 flex-1"
                value={col.defaultValue ?? ""}
                onChange={(e) =>
                  handleUpdateColumn(editingTable.name, idx, {
                    defaultValue: e.target.value || null,
                  })
                }
                placeholder={gt`default`}
              />
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Delete column`}
                onClick={() => handleDeleteColumn(editingTable.name, idx)}
              >
                <Trash2Icon className="size-3 text-destructive" />
              </Button>
            </div>
          ))}
        </div>

        {/* Foreign Keys editor */}
        <div className="mt-3 space-y-1.5 border-t border-border/60 pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              <T>Foreign Keys</T>
            </span>
            <span className="text-3xs text-muted-foreground">
              <T>Drag any column dot onto another table · Click 1:N to toggle</T>
            </span>
          </div>
          {editingTable.foreignKeys.map((fk, fkIdx) => (
            <div
              key={`${fk.fromColumn}-${fk.toTable}-${fk.toColumn}`}
              className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2 py-1 font-mono text-2xs"
            >
              <span>
                {fk.fromColumn} -&gt; {fk.toTable}.{fk.toColumn}
              </span>
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    handleToggleForeignKeyCardinality(
                      editingTable.name,
                      fk.fromColumn,
                      fk.toTable,
                      fk.toColumn,
                    )
                  }
                >
                  {fk.cardinality}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => handleDeleteForeignKey(editingTable.name, fkIdx)}
                >
                  <Trash2Icon className="size-3 text-destructive" />
                </Button>
              </div>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-1.5">
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" />}>
                {newFkFromCol || gt`From column`}
              </MenuTrigger>
              <MenuPopup>
                {editingTable.columns.map((c) => (
                  <MenuItem key={c.name} onClick={() => setNewFkFromCol(c.name)}>
                    {c.name} ({c.dataType})
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
            <span className="text-muted-foreground">-&gt;</span>
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" />}>
                {newFkToTable || gt`Target table`}
              </MenuTrigger>
              <MenuPopup>
                {effectiveSchema.tables
                  .filter((t) => t.name.toLowerCase() !== editingTable.name.toLowerCase())
                  .map((t) => (
                    <MenuItem
                      key={t.name}
                      onClick={() => {
                        setNewFkToTable(t.name);
                        const pk = t.columns.find((c) => c.primaryKey)?.name ?? t.columns[0]?.name;
                        if (pk) setNewFkToCol(pk);
                      }}
                    >
                      {t.name}
                    </MenuItem>
                  ))}
              </MenuPopup>
            </Menu>
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" />}>
                {newFkToCol || gt`Target column`}
              </MenuTrigger>
              <MenuPopup>
                {(
                  effectiveSchema.tables.find(
                    (t) => t.name.toLowerCase() === newFkToTable.toLowerCase(),
                  )?.columns ?? []
                ).map((c) => (
                  <MenuItem key={c.name} onClick={() => setNewFkToCol(c.name)}>
                    {c.name} ({c.dataType})
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setNewFkCard((c) => (c === "1:N" ? "1:1" : "1:N"))}
            >
              {newFkCard}
            </Button>
            <Button
              size="xs"
              variant="secondary"
              disabled={!newFkFromCol.trim() || !newFkToTable.trim() || !newFkToCol.trim()}
              onClick={() => handleAddForeignKey(editingTable.name)}
            >
              <PlusIcon className="size-3" />
              <T>Connect</T>
            </Button>
          </div>
        </div>
      </div>
    ) : null;

  const renderRisksDrawer = () =>
    showRisks && effectiveDiff ? (
      <div className="max-h-52 shrink-0 overflow-y-auto border-b border-border bg-card/95 px-3 py-2.5 transition-[opacity,transform] duration-150 ease-out starting:-translate-y-1 starting:opacity-0">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <AlertTriangleIcon
              className={`size-3.5 ${
                highRisks > 0
                  ? "text-destructive"
                  : riskCount > 0
                    ? "text-warning"
                    : "text-muted-foreground"
              }`}
            />
            <span>{gt`Migration Risks (${riskCount})`}</span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Close risks panel`}
            onClick={() => setShowRisks(false)}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
        {effectiveDiff.risks.length === 0 ? (
          <div className="rounded-md border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
            <T>No destructive or high-risk migration patterns detected.</T>
          </div>
        ) : (
          <div className="space-y-1.5">
            {effectiveDiff.risks.map((risk, idx) => (
              <div
                key={`${risk.code}-${risk.table}-${risk.column ?? idx}`}
                className="rounded-lg border border-border bg-muted/20 p-2 text-xs"
              >
                <div className="mb-0.5 flex flex-wrap items-center gap-2">
                  <Badge
                    variant={
                      risk.severity === "high"
                        ? "error"
                        : risk.severity === "medium"
                          ? "warning"
                          : "secondary"
                    }
                    size="sm"
                  >
                    {risk.severity.toUpperCase()}
                  </Badge>
                  <span className="font-mono font-semibold">{risk.code}</span>
                  <span className="font-mono text-muted-foreground">
                    {risk.column ? `${risk.table}.${risk.column}` : risk.table}
                  </span>
                </div>
                <p className="text-foreground">{risk.message}</p>
                <p className="mt-0.5 text-muted-foreground">{risk.recommendation}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    ) : null;

  const implicitFkHints = detectImplicitForeignKeys(effectiveSchema.tables);
  const topFkHint = implicitFkHints[0] ?? null;

  const startSqlSplitResize = (
    event: React.PointerEvent<HTMLDivElement>,
    containerEl: HTMLDivElement | null,
  ) => {
    if (event.button !== 0 || !containerEl) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    setIsResizingSqlSplit(true);
    let latestPct = sqlSplitPct;

    const handleMove = (moveEvent: PointerEvent) => {
      const rect = containerEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rightWidth = rect.right - moveEvent.clientX;
      const nextPct = Math.min(74, Math.max(24, Math.round((rightWidth / rect.width) * 1000) / 10));
      latestPct = nextPct;
      setSqlSplitPct(nextPct);
    };

    const handleUp = () => {
      setIsResizingSqlSplit(false);
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
      try {
        window.localStorage.setItem(SQL_SPLIT_STORAGE_KEY, String(latestPct));
      } catch {
        // Ignore storage write errors.
      }
    };

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
  };

  const resetSqlSplit = () => {
    setSqlSplitPct(DEFAULT_SQL_SPLIT_PCT);
    try {
      window.localStorage.setItem(SQL_SPLIT_STORAGE_KEY, String(DEFAULT_SQL_SPLIT_PCT));
    } catch {
      // Ignore storage write errors.
    }
  };

  const renderContent = (heightClass: string, inDialog: boolean) => {
    const ctrlRef = inDialog ? dialogControllerRef : panelControllerRef;
    const zoomRef = inDialog ? dialogZoomLabelRef : panelZoomLabelRef;

    const renderSqlEditorPane = (paneClassName: string) => (
      <div className={`${paneClassName} flex min-h-0 flex-col overflow-hidden p-3`}>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-muted/70 p-0.5">
              <StudioTooltip
                text={gt`Full CREATE TABLE schema for all active tables. Removing a table removes it here.`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setSqlMode("schema");
                    setSqlDraft(null);
                    setSqlError(null);
                  }}
                  className={
                    effectiveSqlMode === "schema"
                      ? "rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-colors duration-100"
                      : "rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-colors duration-100 hover:text-foreground"
                  }
                >
                  <T>Schema</T>
                </button>
              </StudioTooltip>
              {effectiveDiff ? (
                <StudioTooltip
                  text={gt`Incremental migration SQL (ALTER / DROP / CREATE) for your changes`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSqlMode("migration");
                      setSqlDraft(null);
                      setSqlError(null);
                    }}
                    className={
                      effectiveSqlMode === "migration"
                        ? "rounded-sm bg-background px-2 py-0.5 text-2xs font-medium text-foreground shadow-2xs transition-colors duration-100"
                        : "rounded-sm px-2 py-0.5 text-2xs text-muted-foreground transition-colors duration-100 hover:text-foreground"
                    }
                  >
                    <T>Migration</T>
                  </button>
                </StudioTooltip>
              ) : null}
            </div>
            {sqlError ? (
              <Badge variant="warning" size="sm">
                <T>Incomplete SQL</T>
              </Badge>
            ) : sqlDraft !== null ? (
              <Badge variant="success" size="sm">
                <T>Synced</T>
              </Badge>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {sqlDraft !== null && !sqlError ? (
              <StudioTooltip text={gt`Format SQL from the current diagram`}>
                <Button size="xs" variant="ghost" onClick={() => setSqlDraft(null)}>
                  <T>Format</T>
                </Button>
              </StudioTooltip>
            ) : null}
            <StudioTooltip text={gt`Copy SQL DDL to clipboard`}>
              <Button size="xs" variant="outline" disabled={!displayedSql} onClick={handleCopySql}>
                {copiedSql ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                {copiedSql ? gt`Copied` : gt`Copy SQL`}
              </Button>
            </StudioTooltip>
          </div>
        </div>
        {sqlError ? (
          <div className="mb-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1 font-mono text-2xs text-warning-foreground">
            {sqlError}
          </div>
        ) : null}
        <StudioSqlEditor
          value={displayedSql}
          onChange={handleSqlChange}
          onFormat={() => setSqlDraft(null)}
          canFormat={sqlDraft !== null && !sqlError}
          tables={effectiveSchema.tables}
          sqlError={sqlError}
          ariaLabel={gt`SQL DDL editor`}
          placeholder={gt`-- Type PostgreSQL DDL to update the ERD live:\nCREATE TABLE "invoices" (\n  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  "created_at" timestamptz NOT NULL DEFAULT now()\n);`}
        />
      </div>
    );

    if (!showErd && showSql) {
      return renderSqlEditorPane(heightClass);
    }

    const erdPane = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <ErdCanvas
            heightClass="min-h-0 flex-1"
            visibleTables={visibleTables}
            diffByTable={diffByTable}
            changedOnly={changedOnly}
            initialPositions={initialPositions}
            collabTool={inDialog ? "interact" : collabTool}
            collabPins={collabPins}
            editingTableName={inDialog ? null : editingTableName}
            onCollabTablePin={inDialog ? undefined : onCollabTablePin}
            onCollabPinSelect={inDialog ? undefined : onCollabPinSelect}
            onSelectEditTable={
              inDialog
                ? undefined
                : (name) => selectEditingTable(editingTableName === name ? null : name)
            }
            onDeleteTable={inDialog ? undefined : handleDeleteTable}
            onConnectForeignKey={inDialog ? undefined : handleConnectForeignKey}
            onToggleForeignKeyCardinality={inDialog ? undefined : handleToggleForeignKeyCardinality}
            onRemoveForeignKeyBySpec={inDialog ? undefined : handleRemoveForeignKeyBySpec}
            onRegisterController={(ctrl) => {
              if (inDialog) dialogControllerRef.current = ctrl;
              else panelControllerRef.current = ctrl;
            }}
            onZoomDisplay={(label) => {
              const target = inDialog ? dialogZoomLabelRef.current : panelZoomLabelRef.current;
              if (target) target.textContent = label;
            }}
          />

          {/* Floating Top-Right Filter & Changed HUD (keeps Row 2 toolbar collision-free at any width) */}
          <div className="pointer-events-none absolute top-2.5 right-3 z-20 flex items-center gap-1.5">
            <div className="pointer-events-auto flex items-center gap-1 rounded-lg border border-border bg-background/95 p-1 shadow-sm backdrop-blur-sm">
              <Input
                size="sm"
                className="w-32"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={gt`Filter tables...`}
              />
              {effectiveDiff ? (
                <StudioTooltip text={gt`Show only tables and columns that changed`}>
                  <Button
                    size="xs"
                    variant={changedOnly ? "secondary" : "ghost"}
                    onClick={() => setChangedOnly((v) => !v)}
                  >
                    <T>Changed</T>
                  </Button>
                </StudioTooltip>
              ) : null}
            </div>
          </div>

          {/* Floating Figma-style Zoom & Status HUD (anchored to ERD canvas only, never overlaps drawer) */}
          <div className="pointer-events-none absolute right-3 bottom-3 left-3 z-20 flex items-center justify-between gap-2">
            <div className="pointer-events-auto flex items-center gap-0.5 rounded-lg border border-border bg-background/95 px-1.5 py-1 shadow-md backdrop-blur-sm">
              <StudioTooltip text={gt`Zoom out the diagram`} side="top">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Zoom out`}
                  onClick={() => ctrlRef.current?.zoomBy(-0.15)}
                >
                  <ZoomOutIcon className="size-3.5" />
                </Button>
              </StudioTooltip>
              <span
                ref={zoomRef}
                className="min-w-9 text-center font-mono text-2xs text-muted-foreground"
              >
                100%
              </span>
              <StudioTooltip text={gt`Zoom in the diagram`} side="top">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Zoom in`}
                  onClick={() => ctrlRef.current?.zoomBy(0.15)}
                >
                  <ZoomInIcon className="size-3.5" />
                </Button>
              </StudioTooltip>
              <StudioTooltip text={gt`Fit all tables inside the canvas`} side="top">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Fit to view`}
                  onClick={() => ctrlRef.current?.fitToView()}
                >
                  <ScanIcon className="size-3.5" />
                </Button>
              </StudioTooltip>
              <StudioTooltip text={gt`Auto-arrange tables by foreign key hierarchy`} side="top">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Auto-arrange tables`}
                  onClick={() => ctrlRef.current?.tidyLayout()}
                >
                  <LayoutGridIcon className="size-3.5" />
                </Button>
              </StudioTooltip>
              <StudioTooltip text={gt`Reset zoom and table positions`} side="top">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Reset view`}
                  onClick={() => ctrlRef.current?.resetView()}
                >
                  <RotateCcwIcon className="size-3.5" />
                </Button>
              </StudioTooltip>
              <span className="mx-1 h-3.5 w-px bg-border" />
              <span className="px-1 font-mono text-3xs text-muted-foreground">
                {manifest.sourceFormat} ·{" "}
                {allTables.length === 1 ? gt`1 table` : gt`${allTables.length} tables`}
              </span>
            </div>

            <div className="pointer-events-auto flex items-center gap-1.5">
              {!inDialog && topFkHint ? (
                <StudioTooltip
                  text={gt`Detected matching *_id column. Click to link this foreign key automatically.`}
                  side="top"
                >
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() =>
                      handleConnectForeignKey(
                        topFkHint.fromTable,
                        topFkHint.fromColumn,
                        topFkHint.toTable,
                        topFkHint.toColumn,
                      )
                    }
                  >
                    <Link2Icon className="size-3 text-primary" />
                    <span className="font-mono text-3xs">
                      {gt`Link ${topFkHint.fromTable}.${topFkHint.fromColumn} -> ${topFkHint.toTable}.${topFkHint.toColumn}`}
                    </span>
                  </Button>
                </StudioTooltip>
              ) : null}
              {!inDialog && collabTool === "edit" ? (
                <StudioTooltip text={gt`Create a new table in this schema draft`} side="top">
                  <Button size="xs" onClick={handleAddTable}>
                    <PlusIcon className="size-3.5" />
                    <T>Add Table</T>
                  </Button>
                </StudioTooltip>
              ) : null}
            </div>
          </div>
        </div>

        {!inDialog ? renderTableEditorDrawer() : null}
      </div>
    );

    if (isSplitView) {
      const splitRef = inDialog ? dialogSplitRef : panelSplitRef;
      return (
        <div
          ref={splitRef}
          className={`flex ${heightClass} min-h-0 overflow-hidden ${isResizingSqlSplit ? "select-none" : ""}`}
        >
          {erdPane}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={gt`Resize ERD and SQL panes`}
            onPointerDown={(event) => startSqlSplitResize(event, splitRef.current)}
            onDoubleClick={resetSqlSplit}
            className={`group relative z-20 flex w-2 shrink-0 cursor-col-resize items-center justify-center bg-transparent transition-colors hover:bg-primary/15 ${
              isResizingSqlSplit ? "bg-primary/25" : ""
            }`}
          >
            <div
              className={`h-full w-px transition-colors group-hover:bg-primary/60 ${
                isResizingSqlSplit ? "bg-primary" : "bg-border"
              }`}
            />
          </div>
          <div
            style={{ width: `${sqlSplitPct}%` }}
            className="flex min-h-0 min-w-56 shrink-0 flex-col bg-background transition-[opacity,transform] duration-150 ease-out starting:translate-x-2 starting:opacity-0"
          >
            {renderSqlEditorPane("min-h-0 flex-1")}
          </div>
        </div>
      );
    }

    return <div className={`flex ${heightClass} min-h-0 flex-col overflow-hidden`}>{erdPane}</div>;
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
        {!isPanel ? (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant="outline">{gt`DB Schema`}</Badge>
              <Badge variant="secondary">{manifest.sourceFormat}</Badge>
              <span className="truncate text-xs font-semibold text-foreground">
                {manifest.title}
              </span>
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
              {effectiveDiff ? (
                <>
                  {effectiveDiff.addedTables > 0 ? (
                    <Badge variant="success">+{effectiveDiff.addedTables}</Badge>
                  ) : null}
                  {effectiveDiff.modifiedTables > 0 ? (
                    <Badge variant="warning">~{effectiveDiff.modifiedTables}</Badge>
                  ) : null}
                  {effectiveDiff.removedTables > 0 ? (
                    <Badge variant="error">-{effectiveDiff.removedTables}</Badge>
                  ) : null}
                  {highRisks > 0 ? (
                    <Badge variant="error">{gt`${highRisks} high risk`}</Badge>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {renderToolbar(false)}
        {renderDraftBar()}
        {renderRisksDrawer()}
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
            {renderRisksDrawer()}
            {renderContent("min-h-0 flex-1", true)}
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}
