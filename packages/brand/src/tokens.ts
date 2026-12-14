/**
 * Canonical Harpia Studio brand tokens.
 *
 * Single source of truth for palette, themes, release-channel badges,
 * and artboard geometry across Desktop (Tauri), Web, CLI, and docs.
 */

export const BRAND_COLORS = {
  /** Primary dark charcoal surface (#0F1115) */
  charcoal: "#0F1115",
  /** Slightly elevated charcoal surface for panels and cards */
  charcoalElevated: "#171A21",
  /** Subtle charcoal border/grid tone */
  charcoalBorder: "#262B36",
  /** Pure white primary feather and wordmark fill */
  white: "#FFFFFF",
  /** Cool silver-gray shading facet fill */
  silver: "#A2AAB6",
  /** Muted slate for secondary text in social cards and blueprints */
  muted: "#8B95A5",
  /** Signature rust-orange accent (#D9531E) */
  rustOrange: "#D9531E",
  /** Preview channel amber badge fill */
  previewAmber: "#EAB308",
  /** Clean light paper surface */
  paper: "#F8FAFC",
  /** Blueprint construction guide cyan */
  blueprintGuide: "#38BDF8",
} as const;

export type BrandTheme = "dark" | "light" | "transparent" | "mono-light" | "mono-dark" | "accent";

export type BrandChannel = "prod" | "preview" | "dev";

export interface MarkPalette {
  /** Optional square canvas background, null for transparent */
  readonly background: string | null;
  /** Optional silhouette backing outline behind all facets (for light/transparent surfaces) */
  readonly backing: string | null;
  /** Primary feather, crown, eye, and beak fill */
  readonly primary: string;
  /** Secondary shading facet fill (cheek shadows, throat chevron) */
  readonly secondary: string;
  /** Secondary opacity override (useful for monochrome shaded variants) */
  readonly secondaryOpacity?: number;
  /** Signature accent wedges (crest highlights, cheek darts) */
  readonly accent: string;
  /** Wordmark ink color */
  readonly wordmark: string;
}

export const MARK_PALETTES: Readonly<Record<BrandTheme, MarkPalette>> = {
  dark: {
    background: BRAND_COLORS.charcoal,
    backing: null,
    primary: BRAND_COLORS.white,
    secondary: BRAND_COLORS.silver,
    accent: BRAND_COLORS.rustOrange,
    wordmark: BRAND_COLORS.white,
  },
  light: {
    background: BRAND_COLORS.paper,
    backing: BRAND_COLORS.charcoal,
    primary: BRAND_COLORS.white,
    secondary: BRAND_COLORS.silver,
    accent: BRAND_COLORS.rustOrange,
    wordmark: BRAND_COLORS.charcoal,
  },
  transparent: {
    background: null,
    backing: BRAND_COLORS.charcoal,
    primary: BRAND_COLORS.white,
    secondary: BRAND_COLORS.silver,
    accent: BRAND_COLORS.rustOrange,
    wordmark: BRAND_COLORS.white,
  },
  "mono-light": {
    background: null,
    backing: null,
    primary: BRAND_COLORS.white,
    secondary: BRAND_COLORS.white,
    secondaryOpacity: 0.62,
    accent: BRAND_COLORS.white,
    wordmark: BRAND_COLORS.white,
  },
  "mono-dark": {
    background: null,
    backing: null,
    primary: BRAND_COLORS.charcoal,
    secondary: BRAND_COLORS.charcoal,
    secondaryOpacity: 0.52,
    accent: BRAND_COLORS.charcoal,
    wordmark: BRAND_COLORS.charcoal,
  },
  accent: {
    background: null,
    backing: null,
    primary: BRAND_COLORS.rustOrange,
    secondary: BRAND_COLORS.rustOrange,
    secondaryOpacity: 0.58,
    accent: BRAND_COLORS.rustOrange,
    wordmark: BRAND_COLORS.rustOrange,
  },
};

export interface ChannelBadgeSpec {
  readonly label: string;
  readonly fill: string;
  readonly ink: string;
}

export const CHANNEL_BADGES: Readonly<Record<Exclude<BrandChannel, "prod">, ChannelBadgeSpec>> = {
  preview: {
    label: "PRE",
    fill: BRAND_COLORS.previewAmber,
    ink: BRAND_COLORS.charcoal,
  },
  dev: {
    label: "DEV",
    fill: BRAND_COLORS.rustOrange,
    ink: BRAND_COLORS.white,
  },
};

export const ARTBOARD = {
  /** Canonical square mark coordinate system (0..1000) */
  size: 1000,
  /** Exact vertical bilateral symmetry axis */
  axisX: 500,
  /** Outer stroke width for silhouette backing on light/transparent surfaces */
  backingStrokeWidth: 34,
} as const;
