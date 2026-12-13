const NIGHTLY_VERSION_PATTERN = /^[^-+]+-nightly\.\d{8}\.\d+$/;
const PREVIEW_VERSION_PATTERN = /^[^-+]+-(?:preview\.\d{8}\.\d+|pr\..+)$/;

export function isNightlyDesktopVersion(version: string): boolean {
  return NIGHTLY_VERSION_PATTERN.test(version);
}

export function isPreviewDesktopVersion(version: string): boolean {
  return PREVIEW_VERSION_PATTERN.test(version);
}
