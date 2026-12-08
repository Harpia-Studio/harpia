import type { SVGProps } from 'react'
import { polyPoints } from './dsl.ts'
import { MARK_SHAPES, SILHOUETTE_BACKING, type MarkShape } from './mark.ts'
import {
  ARTBOARD,
  BRAND_COLORS,
  MARK_PALETTES,
  type BrandTheme,
  type MarkPalette,
} from './tokens.ts'
import { HARPIA_WORDMARK } from './wordmark.ts'

export interface HarpiaMarkProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  readonly theme?: BrandTheme
  readonly size?: number
  readonly cornerRadius?: number
  readonly backing?: boolean
  readonly title?: string
}

function fillForShape(shape: MarkShape, palette: MarkPalette): { fill: string; fillOpacity?: number } {
  if (shape.role === 'secondary') {
    return { fill: palette.secondary, fillOpacity: palette.secondaryOpacity }
  }
  if (shape.role === 'accent') {
    return { fill: palette.accent }
  }
  return { fill: palette.primary }
}

/** Parametric React component for the Harpia Studio Eagle mark. */
export function HarpiaMark({
  theme = 'transparent',
  size = 32,
  cornerRadius = 0,
  backing,
  title = 'Harpia Studio',
  ...svgProps
}: HarpiaMarkProps) {
  const palette = MARK_PALETTES[theme]
  const showBacking = backing ?? palette.backing !== null
  const backingColor = palette.backing ?? BRAND_COLORS.charcoal

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${ARTBOARD.size} ${ARTBOARD.size}`}
      width={size}
      height={size}
      fill="none"
      role="img"
      aria-label={title}
      {...svgProps}
    >
      {title ? <title>{title}</title> : null}
      {palette.background ? (
        <rect
          width={ARTBOARD.size}
          height={ARTBOARD.size}
          rx={cornerRadius > 0 ? cornerRadius : undefined}
          fill={palette.background}
        />
      ) : null}
      {showBacking ? (
        <polygon points={polyPoints(SILHOUETTE_BACKING)} fill={backingColor} />
      ) : null}
      <g>
        {MARK_SHAPES.map((shape) => {
          const style = fillForShape(shape, palette)
          return shape.kind === 'polygon' ? (
            <polygon
              key={shape.id}
              points={polyPoints(shape.points)}
              fill={style.fill}
              fillOpacity={style.fillOpacity}
            />
          ) : (
            <path
              key={shape.id}
              d={shape.d}
              fill={style.fill}
              fillOpacity={style.fillOpacity}
              fillRule={shape.fillRule}
            />
          )
        })}
      </g>
    </svg>
  )
}

export interface HarpiaWordmarkProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  readonly height?: number
  readonly color?: string
  readonly title?: string
}

/** Pure-vector React component for the geometric HARPIA wordmark. */
export function HarpiaWordmark({
  height = 24,
  color = 'currentColor',
  title = 'HARPIA',
  ...svgProps
}: HarpiaWordmarkProps) {
  const aspect = HARPIA_WORDMARK.width / HARPIA_WORDMARK.height
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${HARPIA_WORDMARK.width} ${HARPIA_WORDMARK.height}`}
      width={Math.round(height * aspect)}
      height={height}
      fill="none"
      role="img"
      aria-label={title}
      {...svgProps}
    >
      {title ? <title>{title}</title> : null}
      <g fill={color}>
        {HARPIA_WORDMARK.glyphs.map((item, idx) => (
          <g key={`${item.char}-${idx}`} transform={`translate(${item.x}, 0)`}>
            {item.glyph.paths.map((d, pathIdx) => (
              <path key={pathIdx} d={d} />
            ))}
          </g>
        ))}
      </g>
    </svg>
  )
}
