import type { DbTableSpec } from "@harpia/contracts";

export interface TableRect {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface SmartSnapResult {
  readonly x: number;
  readonly y: number;
  readonly guideX: number | null;
  readonly guideY: number | null;
}

export interface ImplicitFkSuggestion {
  readonly fromTable: string;
  readonly fromColumn: string;
  readonly toTable: string;
  readonly toColumn: string;
}

const GRID_STEP = 16;
const SNAP_THRESHOLD = 8;
const COLLISION_PAD = 20;

export function snapToGrid(value: number, step = GRID_STEP): number {
  return Math.round(value / step) * step;
}

/** Snap dragged card to nearby table edges (Figma smart guides) or the 16px grid. */
export function computeSmartSnap(
  x: number,
  y: number,
  others: ReadonlyArray<TableRect>,
): SmartSnapResult {
  let snappedX = snapToGrid(x);
  let snappedY = snapToGrid(y);
  let guideX: number | null = null;
  let guideY: number | null = null;
  let bestDx = SNAP_THRESHOLD + 1;
  let bestDy = SNAP_THRESHOLD + 1;

  for (const other of others) {
    const dx = Math.abs(x - other.x);
    if (dx <= SNAP_THRESHOLD && dx < bestDx) {
      bestDx = dx;
      snappedX = other.x;
      guideX = other.x;
    }
    const dy = Math.abs(y - other.y);
    if (dy <= SNAP_THRESHOLD && dy < bestDy) {
      bestDy = dy;
      snappedY = other.y;
      guideY = other.y;
    }
  }

  return { x: snappedX, y: snappedY, guideX, guideY };
}

function rectsOverlap(
  x: number,
  y: number,
  w: number,
  h: number,
  other: TableRect,
  pad = COLLISION_PAD,
): boolean {
  return (
    x < other.x + other.w + pad &&
    x + w + pad > other.x &&
    y < other.y + other.h + pad &&
    y + h + pad > other.y
  );
}

/**
 * Push a dropped or newly inserted card to the closest non-overlapping slot
 * along the minimum-penetration axis so two tables can never visually overlap.
 */
export function resolveCardCollision(
  candidate: { readonly x: number; readonly y: number; readonly w: number; readonly h: number },
  others: ReadonlyArray<TableRect>,
  pad = COLLISION_PAD,
): { readonly x: number; readonly y: number } {
  let x = candidate.x;
  let y = candidate.y;

  for (let iter = 0; iter < 32; iter += 1) {
    const blocker = others.find((other) =>
      rectsOverlap(x, y, candidate.w, candidate.h, other, pad),
    );
    if (!blocker) break;

    const pushLeft = blocker.x - candidate.w - pad - x;
    const pushRight = blocker.x + blocker.w + pad - x;
    const pushUp = blocker.y - candidate.h - pad - y;
    const pushDown = blocker.y + blocker.h + pad - y;

    const options: Array<{ dx: number; dy: number; dist: number }> = [
      { dx: pushRight, dy: 0, dist: Math.abs(pushRight) },
      { dx: 0, dy: pushDown, dist: Math.abs(pushDown) },
      { dx: pushLeft, dy: 0, dist: Math.abs(pushLeft) },
      { dx: 0, dy: pushUp, dist: Math.abs(pushUp) },
    ].filter((opt) => x + opt.dx >= 12 && y + opt.dy >= 12);

    options.sort((a, b) => a.dist - b.dist);
    const best = options[0] ?? { dx: 0, dy: pushDown, dist: Math.abs(pushDown) };
    x = snapToGrid(Math.max(12, x + best.dx));
    y = snapToGrid(Math.max(12, y + best.dy));
  }

  return { x, y };
}

/**
 * Topological auto-arrange: places referenced parent/hub tables in left columns
 * and child tables that reference them in columns to their right, with zero overlap.
 */
export function computeTopologicalLayout(
  tables: ReadonlyArray<DbTableSpec>,
  cardWidth: number,
  colGap: number,
  rowGap: number,
  getHeight: (table: DbTableSpec) => number,
): Record<string, { x: number; y: number }> {
  const byLower = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
  const depth = new Map<string, number>();

  for (const t of tables) {
    depth.set(t.name.toLowerCase(), 0);
  }

  // Relax FK edges so child tables sit to the right of their referenced parent tables.
  const maxLayer = Math.max(1, Math.min(5, Math.ceil(Math.sqrt(tables.length))));
  for (let pass = 0; pass < tables.length; pass += 1) {
    let changed = false;
    for (const t of tables) {
      const childKey = t.name.toLowerCase();
      let curDepth = depth.get(childKey) ?? 0;
      for (const fk of t.foreignKeys) {
        const parentKey = fk.toTable.toLowerCase();
        if (parentKey === childKey || !byLower.has(parentKey)) continue;
        const parentDepth = depth.get(parentKey) ?? 0;
        const wanted = Math.min(maxLayer, parentDepth + 1);
        if (wanted > curDepth) {
          curDepth = wanted;
          changed = true;
        }
      }
      depth.set(childKey, curDepth);
    }
    if (!changed) break;
  }

  const columns = new Map<number, Array<DbTableSpec>>();
  for (const t of tables) {
    const colIdx = depth.get(t.name.toLowerCase()) ?? 0;
    const list = columns.get(colIdx) ?? [];
    list.push(t);
    columns.set(colIdx, list);
  }

  // If all tables are disconnected (single column 0 with > 3 tables), spread into balanced columns.
  const sortedColKeys = [...columns.keys()].sort((a, b) => a - b);
  if (sortedColKeys.length === 1 && tables.length > 3) {
    const colsPerRow = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(tables.length))));
    const positions: Record<string, { x: number; y: number }> = {};
    const colHeights = new Array<number>(colsPerRow).fill(28);
    for (const table of tables) {
      let bestCol = 0;
      for (let i = 1; i < colsPerRow; i += 1) {
        if ((colHeights[i] ?? 0) < (colHeights[bestCol] ?? 0)) bestCol = i;
      }
      const x = 28 + bestCol * (cardWidth + colGap);
      const y = colHeights[bestCol] ?? 28;
      positions[table.name] = { x, y };
      colHeights[bestCol] = y + getHeight(table) + rowGap;
    }
    return positions;
  }

  const positions: Record<string, { x: number; y: number }> = {};
  sortedColKeys.forEach((colKey, visualCol) => {
    const list = columns.get(colKey) ?? [];
    let y = 28;
    const x = 28 + visualCol * (cardWidth + colGap);
    for (const table of list) {
      positions[table.name] = { x, y };
      y += getHeight(table) + rowGap;
    }
  });
  return positions;
}

/** Detect columns like `user_id` or `organization_id` that lack a FK to a matching table. */
export function detectImplicitForeignKeys(
  tables: ReadonlyArray<DbTableSpec>,
): ReadonlyArray<ImplicitFkSuggestion> {
  const tableByKey = new Map<string, DbTableSpec>();
  for (const t of tables) {
    const lower = t.name.toLowerCase();
    tableByKey.set(lower, t);
    if (lower.endsWith("ies") && lower.length > 3) {
      tableByKey.set(`${lower.slice(0, -3)}y`, t);
    } else if (lower.endsWith("s") && lower.length > 2) {
      tableByKey.set(lower.slice(0, -1), t);
    }
  }

  const suggestions: ImplicitFkSuggestion[] = [];
  for (const table of tables) {
    const existingFkCols = new Set(table.foreignKeys.map((fk) => fk.fromColumn.toLowerCase()));
    for (const col of table.columns) {
      const colLower = col.name.toLowerCase();
      if (!colLower.endsWith("_id") || colLower === "_id" || existingFkCols.has(colLower)) continue;
      const stem = colLower.slice(0, -3);
      const target = tableByKey.get(stem) ?? tableByKey.get(`${stem}s`);
      if (!target || target.name.toLowerCase() === table.name.toLowerCase()) continue;
      const targetPk =
        target.columns.find((c) => c.primaryKey) ??
        target.columns.find((c) => c.name.toLowerCase() === "id");
      if (!targetPk) continue;
      suggestions.push({
        fromTable: table.name,
        fromColumn: col.name,
        toTable: target.name,
        toColumn: targetPk.name,
      });
    }
  }
  return suggestions;
}
