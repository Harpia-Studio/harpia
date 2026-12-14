import {
  ARTBOARD,
  BRAND_COLORS,
  HARPIA_WORDMARK,
  MARK_PALETTES,
  MARK_SHAPES,
  SILHOUETTE_BACKING,
  polyPoints,
  type MarkPalette,
  type MarkShape,
} from "@harpia/brand";
import type { ColorValue } from "react-native";
import Svg, { G, Path, Polygon } from "react-native-svg";

import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";

const EAGLE_VIEWBOX = "155 95 690 800";
const EAGLE_ASPECT_RATIO = 690 / 800;

function fillForShape(
  shape: MarkShape,
  palette: MarkPalette,
): { fill: string; fillOpacity?: number } {
  if (shape.role === "secondary") {
    return { fill: palette.secondary, fillOpacity: palette.secondaryOpacity };
  }
  if (shape.role === "accent") {
    return { fill: palette.accent };
  }
  return { fill: palette.primary };
}

export function HarpiaWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
  readonly monochrome?: boolean;
  readonly backing?: boolean;
  readonly fullArtboard?: boolean;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const useMonochrome = props.monochrome === true;

  const palette: MarkPalette =
    themeAppearance === "dark"
      ? {
          ...MARK_PALETTES.dark,
          background: null,
          backing: null,
        }
      : {
          ...MARK_PALETTES.transparent,
          backing: BRAND_COLORS.charcoal,
        };

  const showBacking = !useMonochrome && (props.backing ?? palette.backing !== null);
  const backingColor = palette.backing ?? BRAND_COLORS.charcoal;
  const monoColor = typeof props.color === "string" ? props.color : palette.primary;

  const viewBox = props.fullArtboard ? `0 0 ${ARTBOARD.size} ${ARTBOARD.size}` : EAGLE_VIEWBOX;
  const width = props.fullArtboard ? props.height : Math.round(props.height * EAGLE_ASPECT_RATIO);

  return (
    <Svg accessibilityLabel="Harpia" height={props.height} width={width} viewBox={viewBox}>
      {showBacking ? <Polygon points={polyPoints(SILHOUETTE_BACKING)} fill={backingColor} /> : null}
      <G>
        {MARK_SHAPES.map((shape) => {
          const style = useMonochrome
            ? {
                fill: monoColor,
                fillOpacity: shape.role === "secondary" ? 0.58 : 1,
              }
            : fillForShape(shape, palette);
          return shape.kind === "polygon" ? (
            <Polygon
              key={shape.id}
              points={polyPoints(shape.points)}
              fill={style.fill}
              fillOpacity={style.fillOpacity}
            />
          ) : (
            <Path
              key={shape.id}
              d={shape.d}
              fill={style.fill}
              fillOpacity={style.fillOpacity}
              fillRule={shape.fillRule}
            />
          );
        })}
      </G>
    </Svg>
  );
}

export function HarpiaWordmarkLetters(props: { readonly height: number; readonly color: string }) {
  const aspect = HARPIA_WORDMARK.width / HARPIA_WORDMARK.height;
  return (
    <Svg
      accessibilityLabel="HARPIA"
      height={props.height}
      width={Math.round(props.height * aspect)}
      viewBox={`0 0 ${HARPIA_WORDMARK.width} ${HARPIA_WORDMARK.height}`}
    >
      <G fill={props.color}>
        {HARPIA_WORDMARK.glyphs.map((item) => (
          <G key={`${item.char}-${item.x}`} x={item.x} y={0}>
            {item.glyph.paths.map((d) => (
              <Path key={d} d={d} fill={props.color} />
            ))}
          </G>
        ))}
      </G>
    </Svg>
  );
}
