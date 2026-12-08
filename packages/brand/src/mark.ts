/**
 * Canonical Harpia Eagle mark geometry (1000 x 1000 artboard, symmetry axis x = 500).
 *
 * Every bilateral anatomical facet is defined once on the left half and
 * mathematically mirrored across `ARTBOARD.axisX`. Adjacent facets share
 * exact named anchor coordinates so there are zero hairline seam cracks.
 */

import {
  type BoundingBox,
  type Pt,
  computeBounds,
  fmt,
  lineCircleIntersections,
  mirrorPoly,
  mirrorPt,
  polyPath,
  symPoly,
} from './dsl.ts'
import { ARTBOARD } from './tokens.ts'

export type FacetRole = 'primary' | 'secondary' | 'accent'

export type AnatomyGroup = 'crest' | 'crown' | 'eyes' | 'beak' | 'cheeks' | 'beard'

export interface MarkPolygonShape {
  readonly kind: 'polygon'
  readonly id: string
  readonly group: AnatomyGroup
  readonly role: FacetRole
  readonly side: 'left' | 'right' | 'center'
  readonly points: readonly Pt[]
}

export interface MarkPathShape {
  readonly kind: 'path'
  readonly id: string
  readonly group: AnatomyGroup
  readonly role: FacetRole
  readonly side: 'left' | 'right' | 'center'
  readonly d: string
  readonly fillRule?: 'evenodd' | 'nonzero'
  /** Sampled anchor points used for bounds and blueprint vertex overlays. */
  readonly anchors: readonly Pt[]
}

export type MarkShape = MarkPolygonShape | MarkPathShape

const AXIS = ARTBOARD.axisX

// =============================================================================
// 1. SHARED ANCHOR VERTICES (guaranteeing zero gaps between adjacent facets)
// =============================================================================

const CREST = {
  innerSeamTop: [346, 255] as Pt,
  innerSeamBot: [421, 356] as Pt,
  outerSeamLeft: [246, 397] as Pt,
  outerSeamRight: [308, 410] as Pt,
  lowerSeamLeft: [266, 448] as Pt,
  lowerSeamRight: [321, 446] as Pt,
} as const

const CHEEK = {
  topOuter: [302, 480] as Pt,
  midUpper: [336, 504] as Pt,
  midLower: [354, 543] as Pt,
  innerTip: [397, 563] as Pt,
  bottomInner: [367, 588] as Pt,
  bottomOuter: [302, 601] as Pt,
  orangeTopLeft: [312, 614] as Pt,
  orangeTopRight: [351, 609] as Pt,
  orangeApex: [307, 708] as Pt,
  orangeMid: [325, 670] as Pt,
  ruffInner: [347, 658] as Pt,
} as const

const BEARD = {
  sideTop: [360, 670] as Pt,
  sideTip: [408, 814] as Pt,
  chinTop: [414, 711] as Pt,
  chinV: [AXIS, 814] as Pt,
} as const

/** Exact circular annulus and brow-cut parameters for the left eye. */
export const EYE_SPEC = {
  centerX: 401.0,
  centerY: 503.5,
  outerRadius: 30.5,
  innerRadius: 17.5,
  browSlope: 0.6,
  browIntercept: 261.0,
} as const

// =============================================================================
// 2. CANONICAL LEFT-SIDE & CENTER POLYGONS
// =============================================================================

interface PairedPolygonSpec {
  readonly id: string
  readonly group: AnatomyGroup
  readonly role: FacetRole
  readonly left: readonly Pt[]
}

const PAIRED_POLYGONS: readonly PairedPolygonSpec[] = [
  // Silver shading facets (rendered first in z-order)
  {
    id: 'cheek-upper-shadow',
    group: 'cheeks',
    role: 'secondary',
    left: [
      [304, 474],
      [347, 485],
      [367, 535],
      [394, 549],
      [429, 542],
      [440, 567],
      [378, 579],
      CHEEK.innerTip,
      CHEEK.midLower,
      CHEEK.midUpper,
      CHEEK.topOuter,
    ],
  },
  {
    id: 'cheek-lower-shadow',
    group: 'cheeks',
    role: 'secondary',
    left: [
      CHEEK.bottomInner,
      [392, 614],
      [424, 629],
      CHEEK.ruffInner,
      CHEEK.orangeMid,
      CHEEK.orangeTopRight,
      CHEEK.orangeTopLeft,
      CHEEK.bottomOuter,
    ],
  },

  // Crest feathers (5 fanned harpy plumes)
  {
    id: 'crest-plume-1-inner',
    group: 'crest',
    role: 'primary',
    left: [[343, 133], [435, 363], CREST.innerSeamBot, CREST.innerSeamTop, [335, 240], [324, 195]],
  },
  {
    id: 'crest-plume-2-tall',
    group: 'crest',
    role: 'primary',
    left: [[234, 104], [388, 355], [372, 370], [259, 261], [224, 196]],
  },
  {
    id: 'crest-plume-3-mid',
    group: 'crest',
    role: 'primary',
    left: [[175, 202], [360, 381], [344, 396], [306, 377], [242, 336], [191, 284]],
  },
  {
    id: 'crest-plume-4-outer',
    group: 'crest',
    role: 'primary',
    left: [[162, 303], [300, 391], CREST.outerSeamRight, CREST.outerSeamLeft, [236, 395], [194, 368]],
  },
  {
    id: 'crest-plume-5-lower',
    group: 'crest',
    role: 'primary',
    left: [[191, 394], CREST.lowerSeamRight, CREST.lowerSeamLeft, [223, 438]],
  },

  // Lower beak lateral wing highlight
  {
    id: 'beak-lower-wing',
    group: 'beak',
    role: 'primary',
    left: [[393, 595], [442, 609], [469, 644], [434, 623], [400, 603]],
  },

  // Cheek planes and outer ruff feathers
  {
    id: 'cheek-outer-tuft',
    group: 'cheeks',
    role: 'primary',
    left: [[269, 468], [287, 473], [262, 528], [278, 555], [218, 582]],
  },
  {
    id: 'cheek-main-plane',
    group: 'cheeks',
    role: 'primary',
    left: [
      CHEEK.topOuter,
      CHEEK.midUpper,
      CHEEK.midLower,
      CHEEK.innerTip,
      CHEEK.bottomInner,
      CHEEK.bottomOuter,
      [312, 576],
      [282, 528],
    ],
  },
  {
    id: 'cheek-ruff-feather',
    group: 'cheeks',
    role: 'primary',
    left: [
      [286, 566],
      [294, 579],
      [276, 618],
      CHEEK.orangeTopLeft,
      CHEEK.orangeApex,
      CHEEK.orangeMid,
      CHEEK.ruffInner,
      [314, 790],
      [271, 703],
      [289, 648],
      [232, 695],
      [252, 588],
    ],
  },
  {
    id: 'beard-side-fang',
    group: 'beard',
    role: 'primary',
    left: [BEARD.sideTop, BEARD.sideTip, [406, 837], [341, 753]],
  },

  // Rust-orange signature accent wedges (rendered on top)
  {
    id: 'crest-accent-inner',
    group: 'crest',
    role: 'accent',
    left: [CREST.innerSeamTop, CREST.innerSeamBot, [400, 348]],
  },
  {
    id: 'crest-accent-outer',
    group: 'crest',
    role: 'accent',
    left: [CREST.outerSeamLeft, CREST.outerSeamRight, [314, 427]],
  },
  {
    id: 'crest-accent-lower',
    group: 'crest',
    role: 'accent',
    left: [CREST.lowerSeamLeft, CREST.lowerSeamRight, [327, 464]],
  },
  {
    id: 'cheek-accent-dart',
    group: 'cheeks',
    role: 'accent',
    left: [CHEEK.orangeTopRight, CHEEK.orangeMid, CHEEK.orangeApex, CHEEK.orangeTopLeft],
  },
]

const CROWN_POLYGON: readonly Pt[] = symPoly(
  [
    [AXIS, 306],
    [435, 319],
    [460, 396],
    [404, 368],
    [352, 418],
    [324, 403],
    [346, 449],
    [454, 513],
    [AXIS, 482],
  ],
  AXIS,
)

const BEARD_SILVER_POLYGON: readonly Pt[] = symPoly(
  [
    [AXIS, 768],
    [418, 679],
    [422, 650],
    BEARD.sideTop,
    BEARD.sideTip,
    BEARD.chinTop,
    BEARD.chinV,
  ],
  AXIS,
)

const BEARD_CHIN_POLYGON: readonly Pt[] = symPoly(
  [BEARD.chinV, BEARD.chinTop, [412, 750], [427, 803], [AXIS, 886]],
  AXIS,
)

// =============================================================================
// 3. ANALYTICAL EYE ARCS & BEAK WITH MIRRORED TEARDROP NOSTRILS
// =============================================================================

function buildEyePaths(): readonly [MarkPathShape, MarkPathShape] {
  const { centerX, centerY, outerRadius, innerRadius, browSlope, browIntercept } = EYE_SPEC
  const [outL, outR] = lineCircleIntersections(
    centerX,
    centerY,
    outerRadius,
    browSlope,
    browIntercept,
  )
  const [inL, inR] = lineCircleIntersections(
    centerX,
    centerY,
    innerRadius,
    browSlope,
    browIntercept,
  )

  const leftD = [
    `M ${fmt(outL[0])},${fmt(outL[1])}`,
    `A ${fmt(outerRadius)},${fmt(outerRadius)} 0 1 0 ${fmt(outR[0])},${fmt(outR[1])}`,
    `L ${fmt(inR[0])},${fmt(inR[1])}`,
    `A ${fmt(innerRadius)},${fmt(innerRadius)} 0 1 1 ${fmt(inL[0])},${fmt(inL[1])} Z`,
  ].join(' ')

  const rOutL = mirrorPt(outL, AXIS)
  const rOutR = mirrorPt(outR, AXIS)
  const rInL = mirrorPt(inL, AXIS)
  const rInR = mirrorPt(inR, AXIS)

  const rightD = [
    `M ${fmt(rOutL[0])},${fmt(rOutL[1])}`,
    `A ${fmt(outerRadius)},${fmt(outerRadius)} 0 1 1 ${fmt(rOutR[0])},${fmt(rOutR[1])}`,
    `L ${fmt(rInR[0])},${fmt(rInR[1])}`,
    `A ${fmt(innerRadius)},${fmt(innerRadius)} 0 1 0 ${fmt(rInL[0])},${fmt(rInL[1])} Z`,
  ].join(' ')

  const leftBottom: Pt = [centerX, centerY + outerRadius]
  const rightBottom = mirrorPt(leftBottom, AXIS)

  return [
    {
      kind: 'path',
      id: 'eye-left',
      group: 'eyes',
      role: 'primary',
      side: 'left',
      d: leftD,
      anchors: [outL, outR, inL, inR, leftBottom],
    },
    {
      kind: 'path',
      id: 'eye-right',
      group: 'eyes',
      role: 'primary',
      side: 'right',
      d: rightD,
      anchors: [rOutL, rOutR, rInL, rInR, rightBottom],
    },
  ]
}

function buildBeakShape(): MarkPathShape {
  const outer = symPoly(
    [
      [AXIS, 501],
      [463, 526],
      [448, 576],
      [395, 587],
      [447, 601],
      [476, 632],
      [AXIS, 704],
    ],
    AXIS,
  )

  // Left teardrop nostril control points, then mirrored symmetrically to the right
  const nTop: Pt = [473, 543]
  const nC1: Pt = [466, 544]
  const nC2: Pt = [462, 554]
  const nBot: Pt = [460, 570]
  const nIn: Pt = [477, 558]
  const nC3: Pt = [478, 548]
  const nC4: Pt = [477, 543]

  const nostrilPath = (mirror: boolean): string => {
    const p = (pt: Pt): Pt => (mirror ? mirrorPt(pt, AXIS) : pt)
    const [t, c1, c2, b, inn, c3, c4] = [nTop, nC1, nC2, nBot, nIn, nC3, nC4].map(p) as [
      Pt,
      Pt,
      Pt,
      Pt,
      Pt,
      Pt,
      Pt,
    ]
    return [
      `M ${fmt(t[0])},${fmt(t[1])}`,
      `C ${fmt(c1[0])},${fmt(c1[1])} ${fmt(c2[0])},${fmt(c2[1])} ${fmt(b[0])},${fmt(b[1])}`,
      `L ${fmt(inn[0])},${fmt(inn[1])}`,
      `C ${fmt(c3[0])},${fmt(c3[1])} ${fmt(c4[0])},${fmt(c4[1])} ${fmt(t[0])},${fmt(t[1])} Z`,
    ].join(' ')
  }

  return {
    kind: 'path',
    id: 'beak',
    group: 'beak',
    role: 'primary',
    side: 'center',
    d: `${polyPath(outer)} ${nostrilPath(false)} ${nostrilPath(true)}`,
    fillRule: 'evenodd',
    anchors: outer,
  }
}

/**
 * Closed symmetric die-cut silhouette backing polygon (~16-unit uniform outer
 * contour around every crest plume, cheek tuft, ruff, and chin apex).
 *
 * Rendered as a single pure `<polygon>` behind the facets on `light` and
 * `transparent` surfaces so there is zero dependence on renderer stroke-miter
 * quirks and zero interior pinholes.
 */
export const SILHOUETTE_BACKING: readonly Pt[] = symPoly(
  [
    [AXIS, 290],
    [431, 301],
    [358, 125],
    [349, 118],
    [333, 120],
    [314, 171],
    [300, 176],
    [249, 96],
    [233, 88],
    [218, 99],
    [206, 191],
    [192, 196],
    [174, 186],
    [159, 197],
    [172, 276],
    [166, 286],
    [148, 294],
    [145, 305],
    [178, 373],
    [174, 394],
    [178, 406],
    [213, 452],
    [242, 460],
    [249, 471],
    [201, 581],
    [204, 592],
    [225, 601],
    [231, 611],
    [215, 692],
    [218, 705],
    [231, 712],
    [247, 707],
    [258, 714],
    [304, 804],
    [320, 806],
    [335, 789],
    [347, 789],
    [396, 851],
    [412, 853],
    [425, 840],
    [435, 839],
    [490, 900],
    [AXIS, 903],
  ],
  AXIS,
)

// =============================================================================
// 4. ASSEMBLED CANONICAL SHAPE LIST (ORDERED FOR CLEAN Z-LAYERING)
// =============================================================================

function buildAllMarkShapes(): readonly MarkShape[] {
  const [eyeLeft, eyeRight] = buildEyePaths()
  const beak = buildBeakShape()

  const secondary: MarkShape[] = []
  const primary: MarkShape[] = []
  const accent: MarkShape[] = []

  for (const spec of PAIRED_POLYGONS) {
    const leftShape: MarkPolygonShape = {
      kind: 'polygon',
      id: `${spec.id}-left`,
      group: spec.group,
      role: spec.role,
      side: 'left',
      points: spec.left,
    }
    const rightShape: MarkPolygonShape = {
      kind: 'polygon',
      id: `${spec.id}-right`,
      group: spec.group,
      role: spec.role,
      side: 'right',
      points: mirrorPoly(spec.left, AXIS),
    }
    const bucket =
      spec.role === 'secondary' ? secondary : spec.role === 'accent' ? accent : primary
    bucket.push(leftShape, rightShape)
  }

  secondary.push({
    kind: 'polygon',
    id: 'beard-silver-chevron',
    group: 'beard',
    role: 'secondary',
    side: 'center',
    points: BEARD_SILVER_POLYGON,
  })

  primary.push(
    {
      kind: 'polygon',
      id: 'crown',
      group: 'crown',
      role: 'primary',
      side: 'center',
      points: CROWN_POLYGON,
    },
    eyeLeft,
    eyeRight,
    beak,
    {
      kind: 'polygon',
      id: 'beard-chin-apex',
      group: 'beard',
      role: 'primary',
      side: 'center',
      points: BEARD_CHIN_POLYGON,
    },
  )

  return [...secondary, ...primary, ...accent]
}

export const MARK_SHAPES: readonly MarkShape[] = buildAllMarkShapes()

export const ALL_MARK_VERTICES: readonly Pt[] = MARK_SHAPES.flatMap((shape) =>
  shape.kind === 'polygon' ? shape.points : shape.anchors,
)

export const MARK_BOUNDS: BoundingBox = computeBounds(ALL_MARK_VERTICES)
