//! Source-Faithful UI Studio Engine:
//! 1. Pure-Rust Source Blueprint Inspector (`inspect_ui_source`) — extracts real design tokens
//!    (light/dark hex palettes, radii, spacing, typography), transitive component graph, exact
//!    styles, text literals, state branches, and icon packs from React Native, React, Angular,
//!    Vue, Svelte, and HTML codebases.
//! 2. Deterministic Region-Locked Surgical Patching & Fail-Closed Guard (`apply_region_patches`,
//!    `verify_region_lock`) — guarantees untouched regions outside `allowedRegions` remain
//!    byte-for-byte identical across `/ui-design` and `/ui-explore` variations.
//! 3. Live Real-Component Bundler (`render_source_artifact`) — compiles real React / React Native
//!    components directly from source via local `esbuild` + Harpia's faithful RN-to-DOM runtime
//!    shim and virtual in-memory `fileOverrides` (zero disk mutations, 100% real chrome & theme).
//! 4. Live DOM Capture Script (`live_dom_capture_script`) — captures running Angular/web screens
//!    into region-marked baseline HTML ready for surgical region-locked exploration.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use harpia_protocol::{
    StudioArtifactResult, UiCaptureScriptResult, UiCaptureUrlParams, UiComponentBlueprint,
    UiExploreBuildParams, UiExploreVariantInput, UiInspectParams, UiRenderSourceParams,
    UiSourceBlueprint, UiVerifyExploreParams, UiVerifyExploreReport,
};

use crate::ui_icons;
use crate::ui_studio;

const MAX_INSPECT_FILES: usize = 36;
const MAX_STYLE_SNIPPET_CHARS: usize = 2400;
const MAX_TEMPLATE_SNIPPET_CHARS: usize = 3200;
const REGION_OPEN_PREFIX: &str = "<!-- @harpia-region:";
const REGION_CLOSE_PREFIX: &str = "<!-- @/harpia-region:";

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RepoStudioPreset {
    #[serde(default)]
    viewport: Option<String>,
    #[serde(default)]
    theme_mode: Option<String>,
    #[serde(default)]
    shell_harness: Option<String>,
    #[serde(default)]
    module_mocks: BTreeMap<String, String>,
    #[serde(default)]
    css_files: Vec<String>,
    #[serde(default)]
    extra_css: Option<String>,
    #[serde(default)]
    extra_icons: Vec<String>,
}

fn find_repo_preset_path(repo_root: &Path) -> Option<PathBuf> {
    for rel in [".harpia/ui-studio.json", "harpia.studio.json"] {
        let p = repo_root.join(rel);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn load_repo_preset(repo_root: &Path) -> Option<(PathBuf, RepoStudioPreset)> {
    let path = find_repo_preset_path(repo_root)?;
    let raw = fs::read_to_string(&path).ok()?;
    let preset: RepoStudioPreset = serde_json::from_str(&raw).ok()?;
    Some((path, preset))
}

// ---------------------------------------------------------------------------
// 1. Source Blueprint Inspector (Pure Rust)
// ---------------------------------------------------------------------------

pub fn inspect_ui_source(
    repo_root: &Path,
    params: &UiInspectParams,
) -> Result<UiSourceBlueprint, String> {
    if params.entry_file.trim().is_empty() {
        return Err("entryFile cannot be empty".to_owned());
    }
    let root = params
        .repo_path
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| repo_root.to_path_buf());
    if !root.is_dir() {
        return Err(format!(
            "repository directory does not exist: {}",
            root.display()
        ));
    }

    let framework = detect_framework(&root, &params.entry_file);
    let icon_packs = ui_icons::detect_repo_icon_packs(&root);
    let tokens = extract_repo_design_tokens(&root);

    let max_depth = params.max_depth.unwrap_or(3).min(5);
    let mut queue: VecDeque<(PathBuf, u32)> = VecDeque::new();
    let mut visited: BTreeSet<PathBuf> = BTreeSet::new();

    let entry_abs = resolve_entry_path(&root, &params.entry_file)?;
    queue.push_back((entry_abs.clone(), 0));
    visited.insert(entry_abs.clone());

    for extra in &params.extra_files {
        if let Ok(extra_abs) = resolve_entry_path(&root, extra)
            && visited.insert(extra_abs.clone())
        {
            queue.push_back((extra_abs, 0));
        }
    }

    let mut components: Vec<UiComponentBlueprint> = Vec::new();
    let mut all_icons: BTreeSet<String> = BTreeSet::new();
    let mut suggested_mocks: BTreeSet<String> = BTreeSet::new();
    let preset_path = find_repo_preset_path(&root).map(|p| {
        p.strip_prefix(&root)
            .unwrap_or(&p)
            .to_string_lossy()
            .replace('\\', "/")
    });

    while let Some((file_path, depth)) = queue.pop_front() {
        if components.len() >= MAX_INSPECT_FILES {
            break;
        }
        let Ok(src) = fs::read_to_string(&file_path) else {
            continue;
        };
        let rel_path = file_path
            .strip_prefix(&root)
            .unwrap_or(&file_path)
            .to_string_lossy()
            .replace('\\', "/");

        let mut companion_html = String::new();
        let mut companion_css = String::new();
        if framework == "angular" && rel_path.ends_with(".ts") {
            let html_sibling = file_path.with_extension("html");
            if let Ok(h) = fs::read_to_string(&html_sibling) {
                companion_html = h;
            }
            for ext in ["scss", "css"] {
                let css_sibling = file_path.with_extension(ext);
                if let Ok(c) = fs::read_to_string(&css_sibling) {
                    companion_css = c;
                    break;
                }
            }
        }

        let region_id = slugify_region_from_path(&rel_path);
        let component_name = extract_primary_component_name(&src, &rel_path);
        let icons = extract_icons_from_source(&src, &companion_html);
        for ic in &icons {
            all_icons.insert(ic.clone());
        }
        let text_literals = extract_text_literals(&src, &companion_html);
        let style_summary = extract_style_summary(&src, &companion_css, &companion_html);
        let template_snippet = extract_template_snippet(&src, &companion_html);
        let state_branches = extract_state_branches(&src, &companion_html);

        let local_imports = extract_local_imports(&src, &file_path, &root);
        let mut imported_components = Vec::new();
        for imp_path in local_imports {
            let imp_rel = imp_path
                .strip_prefix(&root)
                .unwrap_or(&imp_path)
                .to_string_lossy()
                .replace('\\', "/");
            if is_likely_ui_component_path(&imp_rel) {
                imported_components.push(imp_rel);
                if depth < max_depth && visited.insert(imp_path.clone()) {
                    queue.push_back((imp_path, depth + 1));
                }
            } else if is_likely_mockable_service_or_hook(&imp_rel) {
                suggested_mocks.insert(imp_rel);
            }
        }

        components.push(UiComponentBlueprint {
            region_id,
            component_name,
            file_path: rel_path,
            icons,
            text_literals,
            style_summary,
            template_snippet,
            state_branches,
            imported_components,
        });
    }

    let region_ids: Vec<String> = components.iter().map(|c| c.region_id.clone()).collect();
    let can_live_render = matches!(framework.as_str(), "react-native-expo" | "react-web")
        && find_esbuild_binary_or_module(&root).is_some();
    let recommended_mode = if can_live_render {
        "live-source-render (harpia_studio_ui_render_source) for 1:1 real component execution + virtual fileOverrides for surgical variants".to_owned()
    } else if framework == "angular" {
        "live-url-capture (harpia_studio_ui_capture_url) OR blueprint-faithful template with <!-- @harpia-region:ID --> markers + regionPatches".to_owned()
    } else {
        "blueprint-faithful ui-show with <!-- @harpia-region:ID --> markers + region-locked ui-explore".to_owned()
    };

    Ok(UiSourceBlueprint {
        repo_path: root.display().to_string(),
        entry_file: params.entry_file.clone(),
        framework,
        icon_packs,
        light_tokens: tokens.light,
        dark_tokens: tokens.dark,
        radii: tokens.radii,
        spacing: tokens.spacing,
        typography: tokens.typography,
        generated_css_tokens: tokens.css_block,
        components,
        region_ids,
        all_icons: all_icons.into_iter().collect(),
        suggested_mocks: suggested_mocks.into_iter().collect(),
        preset_path,
        can_live_render,
        recommended_mode,
    })
}

fn resolve_entry_path(root: &Path, raw: &str) -> Result<PathBuf, String> {
    let p = Path::new(raw);
    let candidate = if p.is_absolute() {
        p.to_path_buf()
    } else {
        root.join(p)
    };
    if candidate.is_file() {
        return Ok(candidate);
    }
    for ext in ["tsx", "ts", "jsx", "js", "html", "vue", "svelte"] {
        let with_ext = PathBuf::from(format!("{}.{ext}", candidate.display()));
        if with_ext.is_file() {
            return Ok(with_ext);
        }
    }
    Err(format!("entry file not found: {}", candidate.display()))
}

fn detect_framework(root: &Path, entry_file: &str) -> String {
    if let Ok(pkg_raw) = fs::read_to_string(root.join("package.json")) {
        if pkg_raw.contains("\"react-native\"") || pkg_raw.contains("\"expo\"") {
            return "react-native-expo".to_owned();
        }
        if pkg_raw.contains("\"@angular/core\"") {
            return "angular".to_owned();
        }
        if pkg_raw.contains("\"svelte\"") {
            return "svelte".to_owned();
        }
        if pkg_raw.contains("\"vue\"") {
            return "vue".to_owned();
        }
        if pkg_raw.contains("\"react\"") {
            return "react-web".to_owned();
        }
    }
    if entry_file.ends_with(".vue") {
        "vue".to_owned()
    } else if entry_file.ends_with(".svelte") {
        "svelte".to_owned()
    } else if entry_file.ends_with(".component.ts") || entry_file.ends_with(".component.html") {
        "angular".to_owned()
    } else if entry_file.ends_with(".tsx") || entry_file.ends_with(".jsx") {
        "react-web".to_owned()
    } else {
        "html".to_owned()
    }
}

struct ExtractedTokens {
    light: BTreeMap<String, String>,
    dark: BTreeMap<String, String>,
    radii: BTreeMap<String, String>,
    spacing: BTreeMap<String, String>,
    typography: BTreeMap<String, String>,
    css_block: String,
}

fn extract_repo_design_tokens(root: &Path) -> ExtractedTokens {
    let mut light = BTreeMap::new();
    let mut dark = BTreeMap::new();
    let mut radii = BTreeMap::new();
    let mut spacing = BTreeMap::new();
    let mut typography = BTreeMap::new();

    // 1. Scan well-known TypeScript/JS theme files (React Native / React)
    let ts_light_candidates = [
        "src/theme/colors.ts",
        "src/theme/light-colors.ts",
        "src/styles/colors.ts",
        "theme/colors.ts",
    ];
    for rel in ts_light_candidates {
        if let Ok(content) = fs::read_to_string(root.join(rel)) {
            parse_ts_string_map(&content, &mut light);
        }
    }
    let ts_dark_candidates = [
        "src/theme/dark-colors.ts",
        "src/styles/dark-colors.ts",
        "theme/dark-colors.ts",
    ];
    for rel in ts_dark_candidates {
        if let Ok(content) = fs::read_to_string(root.join(rel)) {
            parse_ts_string_map(&content, &mut dark);
        }
    }

    let ts_scale_candidates = [
        "src/theme/index.ts",
        "src/theme/typography.ts",
        "src/theme/spacing.ts",
        "src/theme/radii.ts",
        "src/theme/tokens.ts",
    ];
    for rel in ts_scale_candidates {
        if let Ok(content) = fs::read_to_string(root.join(rel)) {
            parse_named_ts_object(&content, "radii", &mut radii);
            parse_named_ts_object(&content, "spacing", &mut spacing);
            parse_named_ts_object(&content, "sizes", &mut typography);
            parse_named_ts_object(&content, "weights", &mut typography);
        }
    }

    // 2. Scan CSS / SCSS theme files (Angular / Tailwind / Web)
    let css_candidates = [
        "src/styles/_themes.scss",
        "src/styles/themes.scss",
        "src/styles/_tokens.scss",
        "src/styles.scss",
        "src/styles.css",
        "src/index.css",
        "src/app/globals.css",
        "src/globals.css",
        "packages/studio-ui/src/renderer/src/index.css",
    ];
    for rel in css_candidates {
        if let Ok(content) = fs::read_to_string(root.join(rel)) {
            parse_css_custom_properties(&content, &mut light, &mut dark);
        }
    }

    let mut css_block = String::new();
    if !light.is_empty() || !dark.is_empty() || !radii.is_empty() {
        css_block.push_str(".app-light {\n");
        for (k, v) in &light {
            let var = css_var_name(k);
            css_block.push_str(&format!("  --{var}: {v};\n"));
        }
        for (k, v) in &radii {
            let var = css_var_name(k);
            let unit_v = if v.chars().all(|c| c.is_ascii_digit()) {
                format!("{v}px")
            } else {
                v.clone()
            };
            css_block.push_str(&format!("  --radius-{var}: {unit_v};\n"));
        }
        css_block.push_str("}\n");

        if !dark.is_empty() {
            css_block.push_str(".app-dark {\n");
            for (k, v) in &dark {
                let var = css_var_name(k);
                css_block.push_str(&format!("  --{var}: {v};\n"));
            }
            for (k, v) in &radii {
                let var = css_var_name(k);
                let unit_v = if v.chars().all(|c| c.is_ascii_digit()) {
                    format!("{v}px")
                } else {
                    v.clone()
                };
                css_block.push_str(&format!("  --radius-{var}: {unit_v};\n"));
            }
            css_block.push_str("}\n");
        }
    }

    ExtractedTokens {
        light,
        dark,
        radii,
        spacing,
        typography,
        css_block,
    }
}

fn css_var_name(key: &str) -> String {
    let trimmed = key.trim_start_matches("--");
    let mut out = String::with_capacity(trimmed.len() + 4);
    for (idx, ch) in trimmed.chars().enumerate() {
        if ch.is_ascii_uppercase() {
            if idx > 0 && !out.ends_with('-') {
                out.push('-');
            }
            out.push(ch.to_ascii_lowercase());
        } else if ch == '_' || ch == ' ' {
            out.push('-');
        } else {
            out.push(ch);
        }
    }
    out
}

fn parse_ts_string_map(src: &str, out: &mut BTreeMap<String, String>) {
    for line in src.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('*') || trimmed.starts_with("/*") {
            continue;
        }
        let Some((lhs, rhs)) = trimmed.split_once(':') else {
            continue;
        };
        let key = lhs.trim().trim_matches('"').trim_matches('\'');
        if key.is_empty()
            || !key
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            continue;
        }
        let rhs_trim = rhs.trim().trim_end_matches(',').trim();
        let val = if (rhs_trim.starts_with('"') && rhs_trim.ends_with('"') && rhs_trim.len() >= 2)
            || (rhs_trim.starts_with('\'') && rhs_trim.ends_with('\'') && rhs_trim.len() >= 2)
        {
            &rhs_trim[1..rhs_trim.len() - 1]
        } else {
            continue;
        };
        if val.starts_with('#')
            || val.starts_with("rgb")
            || val.starts_with("hsl")
            || val.starts_with("oklch")
            || val == "transparent"
        {
            out.insert(key.to_owned(), val.to_owned());
        }
    }
}

fn parse_named_ts_object(src: &str, name: &str, out: &mut BTreeMap<String, String>) {
    let patterns = [
        format!("export const {name}"),
        format!("const {name}"),
        format!("{name}: {{"),
    ];
    for pat in patterns {
        let Some(pos) = src.find(&pat) else {
            continue;
        };
        let after = &src[pos + pat.len()..];
        let Some(open) = after.find('{') else {
            continue;
        };
        let body = &after[open + 1..];
        let mut depth = 1i32;
        let mut end = body.len();
        for (i, b) in body.bytes().enumerate() {
            if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
                if depth == 0 {
                    end = i;
                    break;
                }
            }
        }
        for line in body[..end].lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("//") || trimmed.starts_with('*') {
                continue;
            }
            let Some((lhs, rhs)) = trimmed.split_once(':') else {
                continue;
            };
            let key = lhs.trim().trim_matches('"').trim_matches('\'');
            if key.is_empty()
                || !key
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                continue;
            }
            let val = rhs
                .split("//")
                .next()
                .unwrap_or("")
                .trim()
                .trim_end_matches(',')
                .trim()
                .trim_matches('"')
                .trim_matches('\'');
            if !val.is_empty() && val.len() <= 32 && !val.contains('{') {
                out.insert(key.to_owned(), val.to_owned());
            }
        }
    }
}

fn parse_css_custom_properties(
    src: &str,
    light: &mut BTreeMap<String, String>,
    dark: &mut BTreeMap<String, String>,
) {
    let mut in_dark_block = false;
    let mut in_light_block = false;
    let mut brace_depth = 0i32;
    let mut dark_depth: Option<i32> = None;
    let mut light_depth: Option<i32> = None;
    let mut pending_selector = String::new();

    for line in src.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with("/*") || trimmed.starts_with('*') {
            continue;
        }
        let no_comment = trimmed.split("//").next().unwrap_or("").trim();
        if !no_comment.contains('{')
            && !no_comment.contains('}')
            && !no_comment.starts_with("--")
            && !no_comment.contains(';')
        {
            pending_selector.push(' ');
            pending_selector.push_str(no_comment);
        }
        if no_comment.contains('{') {
            let before_brace = no_comment.split('{').next().unwrap_or("");
            pending_selector.push(' ');
            pending_selector.push_str(before_brace);
            let sel_lower = pending_selector.to_ascii_lowercase();
            let is_light = sel_lower.contains("data-theme=\"light\"")
                || sel_lower.contains("data-theme='light'")
                || sel_lower.contains("light-theme")
                || sel_lower.contains("prefers-color-scheme: light")
                || sel_lower.contains("prefers-color-scheme:light");
            let is_dark = !is_light
                && (sel_lower.contains("data-theme=\"dark\"")
                    || sel_lower.contains("data-theme='dark'")
                    || sel_lower.contains("dark-theme")
                    || sel_lower.contains(".dark")
                    || sel_lower.contains("prefers-color-scheme: dark")
                    || sel_lower.contains("prefers-color-scheme:dark"));
            if is_dark {
                in_dark_block = true;
                in_light_block = false;
                dark_depth = Some(brace_depth + 1);
            } else if is_light {
                in_light_block = true;
                in_dark_block = false;
                light_depth = Some(brace_depth + 1);
            }
            pending_selector.clear();
        }
        for ch in no_comment.chars() {
            if ch == '{' {
                brace_depth += 1;
            } else if ch == '}' {
                if dark_depth == Some(brace_depth) {
                    in_dark_block = false;
                    dark_depth = None;
                }
                if light_depth == Some(brace_depth) {
                    in_light_block = false;
                    light_depth = None;
                }
                brace_depth = (brace_depth - 1).max(0);
                pending_selector.clear();
            }
        }
        if let Some(var_pos) = no_comment.find("--")
            && let Some((lhs, rhs)) = no_comment[var_pos..].split_once(':')
        {
            let key = lhs.trim();
            let val = rhs.split(';').next().unwrap_or("").trim();
            if key.starts_with("--")
                && key.len() <= 48
                && !val.is_empty()
                && val.len() <= 64
                && !val.contains('{')
            {
                let clean_key = key.trim_start_matches("--").to_owned();
                if in_dark_block && !in_light_block {
                    dark.insert(clean_key, val.to_owned());
                } else {
                    light.insert(clean_key, val.to_owned());
                }
            }
        }
    }
}

fn slugify_region_from_path(rel_path: &str) -> String {
    let stem = Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("section");
    let cleaned = stem
        .trim_end_matches(".screen")
        .trim_end_matches(".component")
        .trim_end_matches(".page");
    let mut slug = String::new();
    for ch in cleaned.chars() {
        if ch.is_ascii_alphanumeric() {
            if ch.is_ascii_uppercase() && !slug.is_empty() && !slug.ends_with('-') {
                slug.push('-');
            }
            slug.push(ch.to_ascii_lowercase());
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        "region".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn extract_primary_component_name(src: &str, rel_path: &str) -> String {
    for needle in [
        "export function ",
        "export default function ",
        "export const ",
        "export class ",
    ] {
        if let Some(pos) = src.find(needle) {
            let after = &src[pos + needle.len()..];
            let name: String = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if !name.is_empty() && name.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
                return name;
            }
        }
    }
    slugify_region_from_path(rel_path)
}

fn extract_icons_from_source(src: &str, companion_html: &str) -> Vec<String> {
    let mut found: BTreeSet<String> = BTreeSet::new();
    let combined = if companion_html.is_empty() {
        src.to_owned()
    } else {
        format!("{src}\n{companion_html}")
    };

    // Match icon="...", activeIcon="...", inactiveIcon="...", name="..." inside Icon tags
    for attr in [
        "icon=\"",
        "icon='",
        "activeIcon=\"",
        "activeIcon='",
        "inactiveIcon=\"",
        "inactiveIcon='",
    ] {
        let q = attr.as_bytes().last().copied().unwrap_or(b'"');
        let mut rest = combined.as_str();
        while let Some(pos) = rest.find(attr) {
            let after = &rest[pos + attr.len()..];
            if let Some(end) = after.find(char::from(q)) {
                let candidate = after[..end].trim();
                if is_valid_icon_token(candidate) {
                    found.insert(candidate.to_owned());
                }
                rest = &after[end + 1..];
            } else {
                break;
            }
        }
    }

    for tag in [
        "<Ionicons",
        "<MaterialIcons",
        "<Feather",
        "<FontAwesome",
        "<MaterialCommunityIcons",
        "<lucide-icon",
    ] {
        let pack = if tag == "<lucide-icon" {
            "Lucide"
        } else {
            tag.trim_start_matches('<')
        };
        let mut rest = combined.as_str();
        while let Some(pos) = rest.find(tag) {
            let after = &rest[pos + tag.len()..];
            let end_tag = after.find('>').unwrap_or(after.len().min(200));
            let snippet = &after[..end_tag];
            for name_attr in ["name=\"", "name='"] {
                let q = name_attr.as_bytes().last().copied().unwrap_or(b'"');
                if let Some(np) = snippet.find(name_attr) {
                    let after_n = &snippet[np + name_attr.len()..];
                    if let Some(ne) = after_n.find(char::from(q)) {
                        let candidate = after_n[..ne].trim();
                        if is_valid_icon_token(candidate) {
                            found.insert(format!("{pack}:{candidate}"));
                        }
                    }
                }
            }
            rest = &after[end_tag.min(after.len())..];
        }
    }

    // Detect Lucide named imports: import { Package, Bell } from 'lucide-...'
    for line in src.lines() {
        if line.contains("lucide-")
            && line.contains('{')
            && line.contains('}')
            && let Some(open) = line.find('{')
            && let Some(close) = line[open + 1..].find('}')
        {
            for part in line[open + 1..open + 1 + close].split(',') {
                let token = part.trim().trim_start_matches("type ").trim();
                let name = token.split_whitespace().next().unwrap_or("");
                if !name.is_empty()
                    && name != "LucideIcon"
                    && name.chars().next().is_some_and(|c| c.is_ascii_uppercase())
                {
                    found.insert(format!("Lucide:{name}"));
                }
            }
        }
    }

    found.into_iter().collect()
}

fn is_valid_icon_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 48
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == ':')
}

fn extract_text_literals(src: &str, companion_html: &str) -> Vec<String> {
    let mut literals: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let combined = if companion_html.is_empty() {
        src
    } else {
        companion_html
    };

    for attr in [
        "title=\"",
        "title='",
        "subtitle=\"",
        "subtitle='",
        "label=\"",
        "label='",
        "placeholder=\"",
        "placeholder='",
        "actionLabel=\"",
        "actionLabel='",
    ] {
        let q = attr.as_bytes().last().copied().unwrap_or(b'"');
        let mut rest = src;
        while let Some(pos) = rest.find(attr) {
            let after = &rest[pos + attr.len()..];
            if let Some(end) = after.find(char::from(q)) {
                let text = after[..end].trim();
                if text.len() >= 2
                    && text.len() <= 96
                    && !text.contains('{')
                    && seen.insert(text.to_owned())
                {
                    literals.push(text.to_owned());
                }
                rest = &after[end + 1..];
            } else {
                break;
            }
        }
    }

    // Extract plain text between JSX/HTML tags >Text<
    let mut rest = combined;
    while let Some(gt) = rest.find('>') {
        let after = &rest[gt + 1..];
        let Some(lt) = after.find('<') else {
            break;
        };
        let text = after[..lt].trim();
        if text.len() >= 2
            && text.len() <= 96
            && !text.contains('{')
            && !text.contains('}')
            && !text.contains("=>")
            && !text.contains(';')
            && text.chars().any(char::is_alphabetic)
            && seen.insert(text.to_owned())
        {
            literals.push(text.to_owned());
            if literals.len() >= 28 {
                break;
            }
        }
        rest = &after[lt..];
    }

    literals
}

fn extract_style_summary(src: &str, companion_css: &str, companion_html: &str) -> String {
    if !companion_css.trim().is_empty() {
        return truncate_chars(companion_css.trim(), MAX_STYLE_SNIPPET_CHARS);
    }
    if let Some(pos) = src.find("StyleSheet.create(") {
        return truncate_chars(src[pos..].trim(), MAX_STYLE_SNIPPET_CHARS);
    }
    // Extract unique Tailwind className snippets for React/HTML
    let target = if companion_html.is_empty() {
        src
    } else {
        companion_html
    };
    let mut classes = Vec::new();
    let mut seen = BTreeSet::new();
    for attr in ["className=\"", "class=\""] {
        let mut rest = target;
        while let Some(pos) = rest.find(attr) {
            let after = &rest[pos + attr.len()..];
            if let Some(end) = after.find('"') {
                let cls = after[..end].trim();
                if !cls.is_empty() && seen.insert(cls.to_owned()) {
                    classes.push(cls.to_owned());
                    if classes.len() >= 24 {
                        break;
                    }
                }
                rest = &after[end + 1..];
            } else {
                break;
            }
        }
    }
    truncate_chars(&classes.join("\n"), MAX_STYLE_SNIPPET_CHARS)
}

fn extract_template_snippet(src: &str, companion_html: &str) -> String {
    if !companion_html.trim().is_empty() {
        return truncate_chars(companion_html.trim(), MAX_TEMPLATE_SNIPPET_CHARS);
    }
    if let Some(pos) = src.rfind("return (") {
        let slice = &src[pos..];
        let end = slice.find("StyleSheet.create(").unwrap_or(slice.len());
        return truncate_chars(slice[..end].trim(), MAX_TEMPLATE_SNIPPET_CHARS);
    }
    String::new()
}

fn extract_state_branches(src: &str, companion_html: &str) -> Vec<String> {
    let lower = format!("{src}\n{companion_html}").to_ascii_lowercase();
    let candidates: &[(&str, &[&str])] = &[
        (
            "loading",
            &["loading", "skeleton", "activityindicator", "spinner"],
        ),
        (
            "empty",
            &[
                "emptystate",
                "listemptycomponent",
                "no items",
                "no packages",
                "empty",
            ],
        ),
        (
            "error",
            &["errorbanner", "error != null", "haserror", "try again"],
        ),
        ("offline", &["offline", "netinfo", "queued"]),
        ("refreshing", &["refreshcontrol", "refreshing"]),
        ("homeowner", &["ishomeowner", "homeowner"]),
        (
            "staff-create",
            &["cancreate", "registersection", "showregister"],
        ),
        ("aggregate", &["isaggregate", "allhoas"]),
        (
            "dark-light",
            &["usetheme", "colorscheme", "dark-colors", "data-theme"],
        ),
    ];
    let mut out = Vec::new();
    for &(label, needles) in candidates {
        if needles.iter().any(|n| lower.contains(n)) {
            out.push(label.to_owned());
        }
    }
    out
}

fn extract_local_imports(src: &str, current_file: &Path, root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let parent = current_file.parent().unwrap_or(root);
    for line in src.lines() {
        let trimmed = line.trim();
        let spec = if let Some(from_pos) = trimmed.find(" from ") {
            let after = trimmed[from_pos + 6..].trim();
            extract_quoted_str(after)
        } else if trimmed.starts_with("import ") {
            extract_quoted_str(trimmed.trim_start_matches("import ").trim())
        } else {
            None
        };
        let Some(spec) = spec else {
            continue;
        };
        if !spec.starts_with('.') {
            continue;
        }
        let base = parent.join(spec);
        let base_str = base.to_string_lossy();
        let candidates = [
            base.clone(),
            PathBuf::from(format!("{base_str}.tsx")),
            PathBuf::from(format!("{base_str}.ts")),
            PathBuf::from(format!("{base_str}.jsx")),
            PathBuf::from(format!("{base_str}.js")),
            base.join("index.tsx"),
            base.join("index.ts"),
            base.join("index.jsx"),
            base.join("index.js"),
        ];
        for c in candidates {
            if c.is_file()
                && let Ok(canon) = c.canonicalize()
            {
                let root_canon = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
                if canon.starts_with(&root_canon) {
                    out.push(canon);
                    break;
                }
            }
        }
    }
    out
}

fn extract_quoted_str(s: &str) -> Option<&str> {
    let first = s.as_bytes().first().copied()?;
    if first != b'\'' && first != b'"' {
        return None;
    }
    let after = &s[1..];
    let end = after.find(char::from(first))?;
    Some(&after[..end])
}

fn is_likely_ui_component_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    if lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.contains("__tests__")
        || lower.contains("/services/")
        || lower.contains("/models/")
        || lower.contains("/constants/")
        || lower.contains("/utils/")
        || lower.contains("-api.")
        || lower.contains(".types.")
    {
        return false;
    }
    lower.ends_with(".tsx")
        || lower.ends_with(".jsx")
        || lower.ends_with(".component.ts")
        || lower.ends_with(".vue")
        || lower.ends_with(".svelte")
}

fn is_likely_mockable_service_or_hook(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    if lower.contains(".test.") || lower.contains(".spec.") || lower.contains(".types.") {
        return false;
    }
    lower.contains("/services/")
        || lower.contains("/hooks/")
        || lower.contains("/context/")
        || lower.contains("-api.")
        || lower.contains(".service.")
        || lower.contains("use-")
        || lower.contains("storage")
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_owned();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push_str("\n/* ... truncated ... */");
    out
}

// ---------------------------------------------------------------------------
// 2. Region-Locked Surgical Patching & Fail-Closed Verification
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct RegionSpan {
    pub id: String,
    pub inner_start: usize,
    pub inner_end: usize,
}

/// Extract all `<!-- @harpia-region:ID --> ... <!-- @/harpia-region:ID -->` spans from HTML.
pub fn find_region_spans(html: &str) -> Vec<RegionSpan> {
    let mut spans = Vec::new();
    let mut cursor = 0usize;
    while cursor < html.len() {
        let rest = &html[cursor..];
        let Some(open_rel) = rest.find(REGION_OPEN_PREFIX) else {
            break;
        };
        let open_start = cursor + open_rel;
        let after_prefix = &html[open_start + REGION_OPEN_PREFIX.len()..];
        let Some(open_end_rel) = after_prefix.find("-->") else {
            break;
        };
        let id = after_prefix[..open_end_rel].trim().to_owned();
        let inner_start = open_start + REGION_OPEN_PREFIX.len() + open_end_rel + 3;
        if id.is_empty() {
            cursor = inner_start;
            continue;
        }

        // Find matching closing marker <!-- @/harpia-region:ID -->
        let after_open = &html[inner_start..];
        let mut search_pos = 0usize;
        let mut found_close = None;
        while search_pos < after_open.len() {
            let sub = &after_open[search_pos..];
            let Some(close_rel) = sub.find(REGION_CLOSE_PREFIX) else {
                break;
            };
            let close_start = search_pos + close_rel;
            let after_close_prefix = &after_open[close_start + REGION_CLOSE_PREFIX.len()..];
            let Some(close_end_rel) = after_close_prefix.find("-->") else {
                break;
            };
            let close_id = after_close_prefix[..close_end_rel].trim();
            if close_id == id {
                found_close = Some((
                    inner_start + close_start,
                    inner_start + close_start + REGION_CLOSE_PREFIX.len() + close_end_rel + 3,
                ));
                break;
            }
            search_pos = close_start + REGION_CLOSE_PREFIX.len() + close_end_rel + 3;
        }

        if let Some((inner_end, after_close)) = found_close {
            spans.push(RegionSpan {
                id,
                inner_start,
                inner_end,
            });
            cursor = after_close;
        } else {
            cursor = inner_start;
        }
    }
    spans
}

pub fn extract_region_contents(html: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for span in find_region_spans(html) {
        if let Some(content) = html.get(span.inner_start..span.inner_end) {
            map.insert(span.id, content.to_owned());
        }
    }
    map
}

/// Apply surgical `regionPatches` onto `base_html`, guaranteeing every byte outside `allowed_regions`
/// remains 100% identical to `base_html`. Wraps patched regions with `data-harpia-changed-region="true"`
/// using `display:contents` so Flex/Grid layouts never shift while Diff Highlight (`D`) outlines only changes.
pub fn apply_region_patches(
    base_html: &str,
    allowed_regions: &[String],
    patches: &BTreeMap<String, String>,
    scoped_css: Option<&str>,
    variant_name: &str,
) -> Result<(String, Vec<String>), String> {
    if patches.is_empty() {
        return Err(format!(
            "variant '{variant_name}' must supply either `html` or non-empty `regionPatches`"
        ));
    }

    let allowed_set: BTreeSet<&str> = allowed_regions.iter().map(String::as_str).collect();
    if !allowed_set.is_empty() {
        let unauthorized: Vec<&str> = patches
            .keys()
            .map(String::as_str)
            .filter(|k| !allowed_set.contains(k))
            .collect();
        if !unauthorized.is_empty() {
            return Err(format!(
                "Region lock violation in variant '{variant_name}': attempted to patch locked region(s) [{}]. Only allowedRegions [{}] may change.",
                unauthorized.join(", "),
                allowed_regions.join(", ")
            ));
        }
    }

    let spans = find_region_spans(base_html);
    let known_ids: BTreeSet<&str> = spans.iter().map(|s| s.id.as_str()).collect();
    let missing: Vec<&str> = patches
        .keys()
        .map(String::as_str)
        .filter(|k| !known_ids.contains(k))
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "variant '{variant_name}' references unknown region(s) [{}] not marked in baseHtml (available regions: [{}]). Wrap regions with <!-- @harpia-region:ID -->...<!-- @/harpia-region:ID -->.",
            missing.join(", "),
            known_ids.into_iter().collect::<Vec<_>>().join(", ")
        ));
    }

    // Reconstruct HTML with exact byte preservation for all untouched regions.
    let mut out = String::with_capacity(base_html.len() + 1024);
    let mut last_idx = 0usize;
    let mut changed = Vec::new();

    for span in &spans {
        if let Some(replacement) = patches.get(&span.id) {
            out.push_str(&base_html[last_idx..span.inner_start]);
            out.push_str(&format!(
                "<div data-harpia-region=\"{}\" data-harpia-changed-region=\"true\" style=\"display:contents\">",
                escape_attr_inline(&span.id)
            ));
            out.push_str(replacement);
            out.push_str("</div>");
            last_idx = span.inner_end;
            if !changed.contains(&span.id) {
                changed.push(span.id.clone());
            }
        }
    }
    out.push_str(&base_html[last_idx..]);

    if let Some(css) = scoped_css.map(str::trim).filter(|c| !c.is_empty()) {
        out = inject_style_into_html(&out, css);
    }

    Ok((out, changed))
}

/// Fail-closed verification that a full-HTML variant did not mutate or delete any locked region
/// outside `allowed_regions`.
pub fn verify_region_lock(
    base_html: &str,
    variant_html: &str,
    allowed_regions: &[String],
    variant_name: &str,
) -> Result<Vec<String>, String> {
    if allowed_regions.is_empty() {
        return Ok(Vec::new());
    }
    let base_regions = extract_region_contents(base_html);
    if base_regions.is_empty() {
        return Err(format!(
            "allowedRegions [{}] specified, but baseHtml contains no <!-- @harpia-region:ID --> markers.",
            allowed_regions.join(", ")
        ));
    }
    let variant_regions = extract_region_contents(variant_html);
    let allowed_set: BTreeSet<&str> = allowed_regions.iter().map(String::as_str).collect();

    let mut violations = Vec::new();
    let mut changed_allowed = Vec::new();

    for (region_id, base_body) in &base_regions {
        match variant_regions.get(region_id) {
            None => {
                if !allowed_set.contains(region_id.as_str()) {
                    violations.push(format!("{region_id} (removed)"));
                }
            }
            Some(var_body) => {
                if var_body != base_body {
                    if allowed_set.contains(region_id.as_str()) {
                        changed_allowed.push(region_id.clone());
                    } else {
                        violations.push(region_id.clone());
                    }
                }
            }
        }
    }

    if !violations.is_empty() {
        return Err(format!(
            "Region lock violation in variant '{variant_name}': locked region(s) modified: [{}]. Only allowedRegions [{}] may change. Use `regionPatches` to mutate only allowed regions safely.",
            violations.join(", "),
            allowed_regions.join(", ")
        ));
    }

    Ok(changed_allowed)
}

fn inject_style_into_html(html: &str, css: &str) -> String {
    let style_tag = format!("<style data-harpia-variant-css=\"true\">{css}</style>");
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.rfind("</head>") {
        format!("{}{}{}", &html[..pos], style_tag, &html[pos..])
    } else if let Some(pos) = lower.rfind("</body>") {
        format!("{}{}{}", &html[..pos], style_tag, &html[pos..])
    } else {
        format!("{html}{style_tag}")
    }
}

fn escape_attr_inline(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// ---------------------------------------------------------------------------
// 3. Live Real-Component Bundler (React & React Native / Expo)
// ---------------------------------------------------------------------------

/// Find `esbuild` in the target repo, Vite's nested node_modules, or Harpia's workspace.
pub fn find_esbuild_binary_or_module(repo_root: &Path) -> Option<PathBuf> {
    let mut search_roots = vec![repo_root.to_path_buf()];
    if let Ok(cwd) = std::env::current_dir() {
        search_roots.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        search_roots.push(parent.to_path_buf());
        if let Some(grand) = parent.parent() {
            search_roots.push(grand.to_path_buf());
            if let Some(great) = grand.parent() {
                search_roots.push(great.to_path_buf());
            }
        }
    }
    // Also check Harpia compile-time manifest dir ancestor when running from source/dev
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(ws_root) = manifest_dir.parent().and_then(Path::parent) {
        search_roots.push(ws_root.to_path_buf());
        search_roots.push(ws_root.join("packages/studio-ui"));
        search_roots.push(ws_root.join("apps/desktop"));
    }

    for root in search_roots {
        let direct = root.join("node_modules/esbuild/package.json");
        if direct.is_file() {
            return Some(direct.parent().unwrap_or(&root).to_path_buf());
        }
        // Check Vite's bundled esbuild via pnpm or hoisted node_modules
        let vite_pkg = root.join("node_modules/vite/package.json");
        if vite_pkg.is_file()
            && let Ok(canon) = vite_pkg.canonicalize()
            && let Some(vite_dir) = canon.parent()
            && let Some(nm_dir) = vite_dir.parent()
        {
            let nested = nm_dir.join("esbuild/package.json");
            if nested.is_file() {
                return Some(nm_dir.join("esbuild"));
            }
        }
    }
    None
}

fn find_react_pair_dir(repo_root: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut candidates = vec![repo_root.to_path_buf()];
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(ws_root) = manifest_dir.parent().and_then(Path::parent) {
        candidates.push(ws_root.join("packages/studio-ui"));
        candidates.push(ws_root.join("apps/desktop"));
        candidates.push(ws_root.to_path_buf());
    }
    for root in candidates {
        let react_pkg = root.join("node_modules/react/package.json");
        let react_dom_pkg = root.join("node_modules/react-dom/package.json");
        if react_pkg.is_file() && react_dom_pkg.is_file() {
            let react_dir = react_pkg
                .canonicalize()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .unwrap_or_else(|| root.join("node_modules/react"));
            let dom_dir = react_dom_pkg
                .canonicalize()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .unwrap_or_else(|| root.join("node_modules/react-dom"));
            return Some((react_dir, dom_dir));
        }
    }
    None
}

/// Compile real React or React Native source code (plus optional virtual in-memory `fileOverrides`
/// and `variants`) into a single offline, self-contained interactive HTML artifact.
#[allow(clippy::too_many_lines)]
pub fn render_source_artifact(
    workspace_root: &Path,
    params: &UiRenderSourceParams,
) -> Result<StudioArtifactResult, String> {
    let repo_root = params
        .repo_path
        .as_deref()
        .map(PathBuf::from)
        .unwrap_or_else(|| workspace_root.to_path_buf());
    if !repo_root.is_dir() {
        return Err(format!(
            "repository directory does not exist: {}",
            repo_root.display()
        ));
    }

    // Merge optional repo preset (.harpia/ui-studio.json or harpia.studio.json) unless disabled.
    let preset = if params.use_preset.unwrap_or(true) {
        load_repo_preset(&repo_root).map(|(_, p)| p)
    } else {
        None
    };

    let mut effective_mocks = preset
        .as_ref()
        .map(|p| p.module_mocks.clone())
        .unwrap_or_default();
    for (k, v) in &params.module_mocks {
        effective_mocks.insert(k.clone(), v.clone());
    }

    let mut effective_css_files = preset
        .as_ref()
        .map(|p| p.css_files.clone())
        .unwrap_or_default();
    for f in &params.css_files {
        if !effective_css_files.contains(f) {
            effective_css_files.push(f.clone());
        }
    }

    let effective_extra_css = match (
        preset.as_ref().and_then(|p| p.extra_css.as_deref()),
        params.extra_css.as_deref(),
    ) {
        (Some(a), Some(b)) => Some(format!("{a}\n{b}")),
        (Some(a), None) => Some(a.to_owned()),
        (None, Some(b)) => Some(b.to_owned()),
        (None, None) => None,
    };

    let mut effective_extra_icons = preset
        .as_ref()
        .map(|p| p.extra_icons.clone())
        .unwrap_or_default();
    for ic in &params.extra_icons {
        if !effective_extra_icons.contains(ic) {
            effective_extra_icons.push(ic.clone());
        }
    }

    let preset_harness = preset
        .as_ref()
        .and_then(|p| p.shell_harness.as_deref())
        .and_then(|tmpl| {
            let entry = params.entry_file.as_deref()?;
            let rel = if entry.starts_with("./") {
                entry.to_owned()
            } else {
                format!("./{}", entry.trim_start_matches('/'))
            };
            let target_expr = if let Some(exp) = params.export_name.as_deref() {
                format!("__HarpiaTargetMod[{exp:?}]")
            } else {
                "(__HarpiaTargetMod.default || Object.values(__HarpiaTargetMod).find((v) => typeof v === 'function'))".to_owned()
            };
            let import_line = format!(
                "import * as __HarpiaTargetMod from {rel:?};\nconst TargetScreen = {target_expr};"
            );
            Some(
                tmpl.replace("/*__HARPIA_TARGET_IMPORT__*/", &import_line)
                    .replace("/*__HARPIA_TARGET_RENDER__*/", "React.createElement(TargetScreen, {})"),
            )
        });

    let effective_harness = params
        .harness_code
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .or(preset_harness);

    if params.entry_file.as_deref().unwrap_or("").trim().is_empty()
        && effective_harness.as_deref().unwrap_or("").trim().is_empty()
    {
        return Err("either `entryFile` or `harnessCode` is required".to_owned());
    }

    let esbuild_dir = find_esbuild_binary_or_module(&repo_root).ok_or_else(|| {
        "esbuild not found in target repo or Harpia workspace node_modules. Install dependencies or use `studio.ui.inspect` + `studio.ui.buildShow`.".to_owned()
    })?;
    let (react_dir, react_dom_dir) = find_react_pair_dir(&repo_root).ok_or_else(|| {
        "matching react + react-dom pair not found in target repo or Harpia workspace node_modules.".to_owned()
    })?;

    let framework = detect_framework(
        &repo_root,
        params.entry_file.as_deref().unwrap_or("harness.tsx"),
    );
    let is_rn = framework == "react-native-expo";
    let viewport = params
        .viewport
        .clone()
        .or_else(|| preset.as_ref().and_then(|p| p.viewport.clone()))
        .unwrap_or_else(|| {
            if is_rn {
                "mobile".to_owned()
            } else {
                "desktop".to_owned()
            }
        });
    let theme_mode = params
        .theme_mode
        .clone()
        .or_else(|| preset.as_ref().and_then(|p| p.theme_mode.clone()))
        .unwrap_or_else(|| "both".to_owned());
    let auto_stub_native = params.auto_stub_native.unwrap_or(true);

    // Multi-variant mode: compile Baseline (real unmodified code) + each variant (virtual fileOverrides only!)
    if !params.variants.is_empty() {
        let mut compiled_variants: Vec<UiExploreVariantInput> = Vec::new();
        let mut all_extracted_icons: BTreeSet<String> = BTreeSet::new();
        let mut source_manifest_variants: Vec<serde_json::Value> = Vec::new();

        let include_base = params.include_baseline.unwrap_or(true);
        let base_html = if include_base {
            let (html, icons) = compile_single_source_html(
                &repo_root,
                &esbuild_dir,
                &react_dir,
                &react_dom_dir,
                params,
                &effective_mocks,
                &params.file_overrides,
                effective_harness.as_deref(),
                &effective_css_files,
                effective_extra_css.as_deref(),
                &effective_extra_icons,
                auto_stub_native,
                is_rn,
                &viewport,
                &theme_mode,
                &format!("{} (Current)", params.title),
            )?;
            all_extracted_icons.extend(icons);
            Some(html)
        } else {
            None
        };

        for (idx, variant) in params.variants.iter().enumerate() {
            let mut merged_overrides = params.file_overrides.clone();
            for (k, v) in &variant.file_overrides {
                merged_overrides.insert(k.clone(), v.clone());
            }
            let (html, icons) = compile_single_source_html(
                &repo_root,
                &esbuild_dir,
                &react_dir,
                &react_dom_dir,
                params,
                &effective_mocks,
                &merged_overrides,
                variant
                    .harness_code
                    .as_deref()
                    .or(effective_harness.as_deref()),
                &effective_css_files,
                effective_extra_css.as_deref(),
                &effective_extra_icons,
                auto_stub_native,
                is_rn,
                &viewport,
                &theme_mode,
                &format!("{} - {}", params.title, variant.name),
            )?;
            all_extracted_icons.extend(icons);
            let changed: Vec<String> = variant
                .file_overrides
                .keys()
                .map(|p| slugify_region_from_path(p))
                .collect();
            source_manifest_variants.push(serde_json::json!({
                "variant": idx + 1,
                "name": variant.name,
                "description": variant.description,
                "changedRegions": changed,
                "fileOverrides": variant.file_overrides,
            }));
            compiled_variants.push(UiExploreVariantInput {
                name: variant.name.clone(),
                description: variant.description.clone(),
                html,
                region_patches: BTreeMap::new(),
                scoped_css: None,
                changed_regions: changed,
            });
        }

        let mut explore_res = ui_studio::build_explore_artifact(&UiExploreBuildParams {
            title: params.title.clone(),
            variants: compiled_variants,
            default_variant: Some(1),
            base_html,
            allowed_regions: Vec::new(),
            include_baseline: Some(include_base),
            repo_path: Some(repo_root.display().to_string()),
            out_path: None,
            share_topic_id: None,
            ask_decision: false,
            decision_question: None,
        })?;
        let rich_manifest = serde_json::json!({
            "kind": "ui-source-explore",
            "title": params.title,
            "repoPath": repo_root.display().to_string(),
            "framework": framework,
            "hasBaseline": include_base,
            "variants": source_manifest_variants,
        });
        if let Ok(rich_str) = serde_json::to_string(&rich_manifest) {
            let safe_inline = rich_str
                .replace("</", "<\\/")
                .replace('\u{2028}', "\\u2028")
                .replace('\u{2029}', "\\u2029");
            if let Some(start) = explore_res
                .html
                .find("<script type=\"application/json\" id=\"harpia-source-manifest\">")
                && let Some(end_rel) = explore_res.html[start..].find("</script>")
            {
                let replace_start = start
                    + "<script type=\"application/json\" id=\"harpia-source-manifest\">".len();
                let replace_end = start + end_rel;
                explore_res
                    .html
                    .replace_range(replace_start..replace_end, &safe_inline);
                explore_res.size_bytes = u32::try_from(explore_res.html.len()).unwrap_or(u32::MAX);
            }
            explore_res.manifest_json = Some(rich_str);
        }
        if let Some(out) = params.out_path.as_deref() {
            let out_path = Path::new(out);
            if let Some(parent) = out_path.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create output dir: {e}"))?;
            }
            fs::write(out_path, &explore_res.html)
                .map_err(|e| format!("failed to write output HTML: {e}"))?;
            explore_res.out_path = Some(out.to_owned());
        }
        explore_res.extracted_icons = all_extracted_icons.into_iter().collect();
        return Ok(explore_res);
    }

    // Single faithful current-UI preview (`ui-show` compiled from real source!)
    let (html, icons) = compile_single_source_html(
        &repo_root,
        &esbuild_dir,
        &react_dir,
        &react_dom_dir,
        params,
        &effective_mocks,
        &params.file_overrides,
        effective_harness.as_deref(),
        &effective_css_files,
        effective_extra_css.as_deref(),
        &effective_extra_icons,
        auto_stub_native,
        is_rn,
        &viewport,
        &theme_mode,
        &params.title,
    )?;

    if let Some(out) = params.out_path.as_deref() {
        let out_path = Path::new(out);
        if let Some(parent) = out_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| format!("failed to create output dir: {e}"))?;
        }
        fs::write(out_path, &html).map_err(|e| format!("failed to write output HTML: {e}"))?;
    }

    let single_manifest = serde_json::json!({
        "kind": "ui-source-show",
        "title": params.title,
        "repoPath": repo_root.display().to_string(),
        "entryFile": params.entry_file,
        "fileOverrides": params.file_overrides,
    });
    Ok(StudioArtifactResult {
        title: params.title.clone(),
        kind: "ui-show".to_owned(),
        size_bytes: u32::try_from(html.len()).unwrap_or(u32::MAX),
        variant_count: 1,
        extracted_icons: icons,
        out_path: params.out_path.clone(),
        html,
        shared_message_id: None,
        shared_decision_id: None,
        manifest_json: serde_json::to_string(&single_manifest).ok(),
    })
}

#[allow(clippy::too_many_arguments)]
fn compile_single_source_html(
    repo_root: &Path,
    esbuild_dir: &Path,
    react_dir: &Path,
    react_dom_dir: &Path,
    params: &UiRenderSourceParams,
    module_mocks: &BTreeMap<String, String>,
    file_overrides: &BTreeMap<String, String>,
    harness_code: Option<&str>,
    css_files: &[String],
    extra_css: Option<&str>,
    extra_icons: &[String],
    auto_stub_native: bool,
    is_rn: bool,
    viewport: &str,
    theme_mode: &str,
    page_title: &str,
) -> Result<(String, Vec<String>), String> {
    let temp_dir = std::env::temp_dir().join(format!("harpia-render-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).map_err(|e| format!("failed to create temp build dir: {e}"))?;

    let config_path = temp_dir.join("build-config.json");
    let script_path = temp_dir.join("bundle.cjs");
    let out_bundle_path = temp_dir.join("bundle.js");
    let out_css_path = temp_dir.join("bundle.css");
    let out_meta_path = temp_dir.join("bundle-meta.json");

    let config = serde_json::json!({
        "repoRoot": repo_root.display().to_string(),
        "esbuildDir": esbuild_dir.display().to_string(),
        "reactDir": react_dir.display().to_string(),
        "reactDomDir": react_dom_dir.display().to_string(),
        "entryFile": params.entry_file,
        "exportName": params.export_name,
        "harnessCode": harness_code,
        "moduleMocks": module_mocks,
        "fileOverrides": file_overrides,
        "autoStubNative": auto_stub_native,
        "isReactNative": is_rn,
        "viewport": viewport,
        "outBundlePath": out_bundle_path.display().to_string(),
        "outMetaPath": out_meta_path.display().to_string(),
    });
    fs::write(
        &config_path,
        serde_json::to_string(&config).map_err(|e| format!("serialize build config: {e}"))?,
    )
    .map_err(|e| format!("write build config: {e}"))?;
    fs::write(&script_path, ESBUILD_RUNNER_CJS)
        .map_err(|e| format!("write bundler script: {e}"))?;

    let output = Command::new("node")
        .arg(&script_path)
        .arg(&config_path)
        .current_dir(repo_root)
        .output()
        .map_err(|e| format!("failed to spawn node bundler: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!(
            "source component bundle failed:\n{}\n{}",
            stderr.trim(),
            stdout.trim()
        ));
    }

    let bundle_js = fs::read_to_string(&out_bundle_path)
        .map_err(|e| format!("failed to read compiled JS bundle: {e}"))?;
    let mut combined_css = fs::read_to_string(&out_css_path).unwrap_or_default();
    for rel_css in css_files {
        let css_path = if Path::new(rel_css).is_absolute() {
            PathBuf::from(rel_css)
        } else {
            repo_root.join(rel_css)
        };
        if let Ok(content) = fs::read_to_string(&css_path) {
            combined_css.push('\n');
            combined_css.push_str(&content);
        }
    }
    if let Some(raw_css) = extra_css {
        combined_css.push('\n');
        combined_css.push_str(raw_css);
    }
    let meta_raw = fs::read_to_string(&out_meta_path).unwrap_or_else(|_| "{}".to_owned());
    let _ = fs::remove_dir_all(&temp_dir);

    let mut icon_set: BTreeSet<String> = extra_icons.iter().cloned().collect();
    if let Ok(meta) = serde_json::from_str::<serde_json::Value>(&meta_raw)
        && let Some(arr) = meta.get("discoveredIcons").and_then(|v| v.as_array())
    {
        for item in arr {
            if let Some(s) = item.as_str() {
                icon_set.insert(s.to_owned());
            }
        }
    }
    let icon_list: Vec<String> = icon_set.into_iter().collect();
    let sprite = ui_icons::build_repo_aware_svg_sprite(
        &icon_list,
        "",
        Some(repo_root),
        ui_studio::builtin_svg_icon_path_pub,
    );

    let html = assemble_live_source_html(
        page_title,
        &bundle_js,
        &combined_css,
        &sprite.sprite_svg,
        viewport,
        theme_mode,
        is_rn,
    );
    Ok((html, icon_list))
}

fn assemble_live_source_html(
    title: &str,
    bundle_js: &str,
    bundle_css: &str,
    sprite_svg: &str,
    viewport: &str,
    theme_mode: &str,
    is_rn: bool,
) -> String {
    let safe_title = escape_attr_inline(title);
    let safe_bundle = bundle_js.replace("</script>", "<\\/script>");
    let safe_css = bundle_css.replace("</style>", "<\\/style>");
    let extra_css_tag = if safe_css.trim().is_empty() {
        String::new()
    } else {
        format!("<style data-harpia-bundle-css=\"true\">\n{safe_css}\n</style>")
    };
    let initial_theme = if theme_mode == "dark" {
        "dark"
    } else {
        "light"
    };
    let show_theme_toggle = theme_mode == "both";
    let (frame_w, frame_h, is_mobile_frame) = match viewport {
        "mobile" => (390, 844, true),
        "tablet" => (768, 1024, false),
        _ => (0, 0, false),
    };

    let stage_css = if is_mobile_frame {
        format!(
            r#"
  body {{ margin:0; background:#0f1115; color:#f4f4f5; font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Inter',system-ui,sans-serif; min-height:100vh; display:flex; flex-direction:column; align-items:center; }}
  .harpia-studio-bar {{ width:100%; max-width:960px; display:flex; flex-wrap:nowrap; align-items:center; justify-content:space-between; gap:10px; height:48px; padding:0 16px; border-bottom:1px solid rgba(255,255,255,0.08); background:#0f1115; position:sticky; top:0; z-index:40; }}
  .harpia-stage {{ padding:20px 16px 32px; display:flex; justify-content:center; width:100%; }}
  .harpia-phone {{ width:{frame_w}px; height:{frame_h}px; border-radius:42px; background:#000; padding:10px; box-shadow:0 24px 64px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.14); position:relative; display:flex; flex-direction:column; flex-shrink:0; }}
  .harpia-screen {{ flex:1; border-radius:33px; overflow:hidden; position:relative; display:flex; flex-direction:column; background:#f7f7f8; }}
  .harpia-status-bar {{ position:absolute; top:0; left:0; right:0; height:47px; padding:14px 24px 0; display:flex; align-items:center; justify-content:space-between; pointer-events:none; z-index:30; font-size:14px; font-weight:600; letter-spacing:-0.01em; }}
  .harpia-island {{ position:absolute; top:11px; left:50%; transform:translateX(-50%); width:112px; height:30px; border-radius:20px; background:#000; z-index:35; pointer-events:none; }}
  .harpia-home-indicator {{ position:absolute; bottom:8px; left:50%; transform:translateX(-50%); width:134px; height:5px; border-radius:999px; background:rgba(128,128,128,0.45); pointer-events:none; z-index:35; }}
  #harpia-root {{ flex:1; display:flex; flex-direction:column; min-height:0; overflow:hidden; position:relative; }}
"#
        )
    } else if frame_w > 0 {
        format!(
            r#"
  body {{ margin:0; background:#0f1115; color:#f4f4f5; font-family:-apple-system,BlinkMacSystemFont,'Inter',system-ui,sans-serif; min-height:100vh; display:flex; flex-direction:column; align-items:center; }}
  .harpia-studio-bar {{ width:100%; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; padding:10px 16px; border-bottom:1px solid rgba(255,255,255,0.08); background:#0f1115; position:sticky; top:0; z-index:40; }}
  .harpia-stage {{ padding:20px 16px 32px; display:flex; justify-content:center; width:100%; }}
  .harpia-phone {{ width:{frame_w}px; height:{frame_h}px; border-radius:20px; border:1px solid rgba(255,255,255,0.14); overflow:hidden; display:flex; flex-direction:column; box-shadow:0 20px 50px rgba(0,0,0,0.45); }}
  .harpia-screen {{ flex:1; display:flex; flex-direction:column; overflow:hidden; position:relative; }}
  #harpia-root {{ flex:1; display:flex; flex-direction:column; min-height:0; overflow:auto; }}
"#
        )
    } else {
        r#"
  body { margin:0; background:#0f1115; color:#f4f4f5; font-family:-apple-system,BlinkMacSystemFont,'Inter',system-ui,sans-serif; min-height:100vh; display:flex; flex-direction:column; }
  .harpia-studio-bar { width:100%; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px; padding:10px 16px; border-bottom:1px solid rgba(255,255,255,0.08); background:#0f1115; position:sticky; top:0; z-index:40; }
  .harpia-stage { flex:1; display:flex; flex-direction:column; width:100%; }
  .harpia-phone, .harpia-screen { flex:1; display:flex; flex-direction:column; width:100%; }
  #harpia-root { flex:1; display:flex; flex-direction:column; min-height:0; }
"#
        .to_owned()
    };

    let mobile_chrome = if is_mobile_frame {
        r#"<div class="harpia-island"></div>
      <div class="harpia-status-bar" id="harpia-status-bar"><span>9:41</span><span>5G 100%</span></div>
      <div id="harpia-root"></div>
      <div class="harpia-home-indicator"></div>"#
    } else {
        r#"<div id="harpia-root"></div>"#
    };

    let theme_buttons = if show_theme_toggle {
        r#"<div class="harpia-pill-group" role="group" aria-label="Theme">
      <button type="button" class="harpia-pill" data-harpia-theme="light">Light</button>
      <button type="button" class="harpia-pill" data-harpia-theme="dark">Dark</button>
    </div>"#
    } else {
        ""
    };

    let badge_label = if is_rn {
        "Live Source (React Native)"
    } else {
        "Live Source (React)"
    };

    format!(
        r#"<!DOCTYPE html>
<html lang="en" data-harpia-artifact="ui-show" data-harpia-source-render="true">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{safe_title}</title>
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  {stage_css}
  .harpia-title {{ display:flex; align-items:center; gap:8px; min-width:0; flex:1; font-size:13px; font-weight:600; color:#f4f4f5; }}
  .harpia-title > span:first-child {{ overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }}
  .harpia-badge {{ flex-shrink:0; font-size:10px; font-weight:600; padding:2px 7px; border-radius:999px; background:rgba(217,83,30,0.16); border:1px solid rgba(217,83,30,0.45); color:#fdba74; white-space:nowrap; }}
  .harpia-controls {{ display:flex; flex-wrap:nowrap; flex-shrink:0; align-items:center; gap:8px; }}
  .harpia-pill-group {{ display:inline-flex; padding:2px; border-radius:8px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); gap:2px; }}
  .harpia-pill {{ appearance:none; border:none; background:transparent; color:#a1a1aa; font-size:11px; font-weight:600; padding:4px 9px; border-radius:6px; cursor:pointer; }}
  .harpia-pill.active {{ background:#d9531e; color:#fff; }}
  .harpia-pill:hover:not(.active) {{ color:#fff; background:rgba(255,255,255,0.08); }}
  @keyframes harpiaSpin {{ from {{ transform: rotate(0deg); }} to {{ transform: rotate(360deg); }} }}
  .harpia-rn-spinner {{ border-radius:999px; border:2.5px solid rgba(128,128,128,0.25); border-top-color:currentColor; animation:harpiaSpin 0.8s linear infinite; display:inline-block; }}
  .harpia-error-box {{ padding:16px; margin:16px; border-radius:8px; background:#2a1215; border:1px solid #ef4444; color:#fecaca; font-family:ui-monospace,monospace; font-size:12px; white-space:pre-wrap; }}
</style>
{extra_css_tag}
</head>
<body>
{sprite_svg}
<header class="harpia-studio-bar">
  <div class="harpia-title">
    <span>{safe_title}</span>
    <span class="harpia-badge">{badge_label}</span>
  </div>
  <div class="harpia-controls">
    <div class="harpia-pill-group" id="harpia-state-pills" style="display:none"></div>
    {theme_buttons}
  </div>
</header>
<main class="harpia-stage">
  <div class="harpia-phone">
    <div class="harpia-screen" id="harpia-screen">
      {mobile_chrome}
    </div>
  </div>
</main>
<script>
window.__HARPIA_INITIAL_THEME__ = "{initial_theme}";
window.__HARPIA_VIEWPORT__ = {{ width: {vp_w}, height: {vp_h} }};
window.__HARPIA_THEME_LISTENERS__ = new Set();
window.__HARPIA_CURRENT_THEME__ = window.__HARPIA_INITIAL_THEME__;
window.__HARPIA_SET_THEME__ = function(mode, fromSync) {{
  window.__HARPIA_CURRENT_THEME__ = mode === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = window.__HARPIA_CURRENT_THEME__;
  document.documentElement.classList.toggle('dark', window.__HARPIA_CURRENT_THEME__ === 'dark');
  const sb = document.getElementById('harpia-status-bar');
  if (sb) sb.style.color = window.__HARPIA_CURRENT_THEME__ === 'dark' ? '#f4f4f5' : '#18181b';
  const sc = document.getElementById('harpia-screen');
  if (sc) sc.style.background = window.__HARPIA_CURRENT_THEME__ === 'dark' ? '#0f1115' : '#f7f7f8';
  document.querySelectorAll('[data-harpia-theme]').forEach((b) => {{
    b.classList.toggle('active', b.getAttribute('data-harpia-theme') === window.__HARPIA_CURRENT_THEME__);
  }});
  window.__HARPIA_THEME_LISTENERS__.forEach((fn) => {{ try {{ fn(window.__HARPIA_CURRENT_THEME__); }} catch (_) {{}} }});
  if (!fromSync && window.parent && window.parent !== window) {{
    try {{ window.parent.postMessage({{ type: 'harpia:child-theme-changed', theme: window.__HARPIA_CURRENT_THEME__ }}, '*'); }} catch (_) {{}}
  }}
}};
window.__HARPIA_STATE_APPLIER__ = null;
window.__HARPIA_APPLY_STATE__ = function(key, fromSync) {{
  if (typeof window.__HARPIA_STATE_APPLIER__ === 'function') {{
    window.__HARPIA_STATE_APPLIER__(key, Boolean(fromSync));
  }}
}};
window.__HARPIA_REGISTER_STATES__ = function(states, activeKey, onSelect) {{
  const box = document.getElementById('harpia-state-pills');
  if (!box || !Array.isArray(states) || states.length === 0) return;
  box.style.display = 'inline-flex';
  box.innerHTML = '';
  let current = activeKey || states[0].key;
  const apply = (key, fromSync) => {{
    if (!states.some((s) => s.key === key)) return;
    current = key;
    box.querySelectorAll('.harpia-pill').forEach((el) => {{
      el.classList.toggle('active', el.getAttribute('data-state-key') === key);
    }});
    try {{ onSelect(key); }} catch (_) {{}}
    if (!fromSync && window.parent && window.parent !== window) {{
      try {{ window.parent.postMessage({{ type: 'harpia:child-state-changed', state: key }}, '*'); }} catch (_) {{}}
    }}
  }};
  window.__HARPIA_STATE_APPLIER__ = apply;
  states.forEach((st) => {{
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-state-key', st.key);
    btn.className = 'harpia-pill' + (st.key === current ? ' active' : '');
    btn.textContent = st.label || st.key;
    btn.addEventListener('click', () => apply(st.key, false));
    box.appendChild(btn);
  }});
}};
window.addEventListener('error', function(ev) {{
  const r = document.getElementById('harpia-root');
  if (r && !r.innerHTML.trim()) {{
    r.innerHTML = '<div class="harpia-error-box">' + String(ev.message || ev.error || 'Runtime error').replace(/</g, '&lt;') + '</div>';
  }}
}});
document.querySelectorAll('[data-harpia-theme]').forEach((btn) => {{
  btn.addEventListener('click', () => window.__HARPIA_SET_THEME__(btn.getAttribute('data-harpia-theme')));
}});
window.__HARPIA_SET_THEME__(window.__HARPIA_INITIAL_THEME__);
</script>
<script>
{safe_bundle}
</script>
</body>
</html>"#,
        vp_w = if frame_w > 0 { frame_w } else { 1280 },
        vp_h = if frame_h > 0 { frame_h } else { 800 },
    )
}

// ---------------------------------------------------------------------------
// 4. Live DOM Capture Script (Angular / Vue / Svelte / Web Apps)
// ---------------------------------------------------------------------------

pub fn live_dom_capture_script() -> UiCaptureScriptResult {
    UiCaptureScriptResult {
        script_js: LIVE_DOM_CAPTURE_JS.to_owned(),
        instructions: [
            "Run this snippet in Chrome DevTools Console (or via Playwright `page.evaluate`) on your running local web app (e.g. Angular localhost:4200).",
            "It serializes the real rendered DOM with computed styles, inline SVGs, and automatic `<!-- @harpia-region:<name> -->` markers (from Angular component host tags, `[data-testid]`, and landmark regions).",
            "Pass the returned HTML string directly to `harpia_studio_ui_build_show` (as `templateHtml`) or `harpia_studio_ui_build_explore` (as `baseHtml` + `allowedRegions` + `regionPatches`) for 100% pixel-identical previews and zero-drift surgical variations.",
        ]
        .join(" "),
    }
}

const LIVE_DOM_CAPTURE_JS: &str = r##"(() => {
  const KEEP_STYLES = [
    'display','position','top','right','bottom','left','z-index',
    'flex','flex-direction','flex-wrap','flex-grow','flex-shrink','flex-basis',
    'align-items','align-self','justify-content','gap','row-gap','column-gap',
    'grid-template-columns','grid-template-rows','grid-column','grid-row',
    'width','min-width','max-width','height','min-height','max-height',
    'margin-top','margin-right','margin-bottom','margin-left',
    'padding-top','padding-right','padding-bottom','padding-left',
    'border-top','border-right','border-bottom','border-left','border-radius',
    'background-color','background-image','color','opacity','box-shadow',
    'font-family','font-size','font-weight','line-height','letter-spacing',
    'text-align','text-transform','text-decoration','white-space','text-overflow',
    'overflow','overflow-x','overflow-y','cursor','box-sizing','transform'
  ];
  const seenRegions = new Map();
  function regionIdFor(el) {
    if (!el || el.nodeType !== 1) return null;
    const explicit = el.getAttribute('data-harpia-region') || el.getAttribute('data-testid');
    let raw = explicit;
    if (!raw && el.tagName.includes('-')) raw = el.tagName.toLowerCase();
    if (!raw && ['HEADER','NAV','MAIN','ASIDE','FOOTER'].includes(el.tagName)) raw = el.tagName.toLowerCase();
    if (!raw) return null;
    const base = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!base) return null;
    const count = seenRegions.get(base) || 0;
    seenRegions.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  }
  function cloneStyled(node, depth) {
    if (node.nodeType === 3) return document.createTextNode(node.textContent || '');
    if (node.nodeType !== 1) return document.createDocumentFragment();
    const tag = node.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'NOSCRIPT' || tag === 'LINK') return document.createDocumentFragment();
    const cs = window.getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden') return document.createDocumentFragment();
    const clone = node.cloneNode(false);
    const decls = [];
    for (const prop of KEEP_STYLES) {
      const val = cs.getPropertyValue(prop);
      if (val && val !== 'none' && val !== 'normal' && val !== 'auto' && val !== '0px' && val !== 'rgba(0, 0, 0, 0)') {
        decls.push(`${prop}:${val}`);
      }
    }
    if (decls.length) clone.setAttribute('style', decls.join(';'));
    if (tag === 'SVG') {
      clone.innerHTML = node.innerHTML;
      return clone;
    }
    for (const child of node.childNodes) {
      const c = cloneStyled(child, depth + 1);
      if (c) clone.appendChild(c);
    }
    const region = depth <= 6 ? regionIdFor(node) : null;
    if (region) {
      clone.setAttribute('data-harpia-region', region);
      const frag = document.createDocumentFragment();
      frag.appendChild(document.createComment(` @harpia-region:${region} `));
      frag.appendChild(clone);
      frag.appendChild(document.createComment(` @/harpia-region:${region} `));
      return frag;
    }
    return clone;
  }
  const bodyCs = window.getComputedStyle(document.body);
  const wrap = document.createElement('div');
  for (const child of document.body.childNodes) {
    wrap.appendChild(cloneStyled(child, 0));
  }
  return `<!DOCTYPE html><html lang="en" data-harpia-artifact="ui-show"><head><meta charset="UTF-8"><title>${document.title || 'Captured UI'}</title><style>*,*::before,*::after{box-sizing:border-box}body{margin:0;background:${bodyCs.backgroundColor};color:${bodyCs.color};font-family:${bodyCs.fontFamily};}</style></head><body>${wrap.innerHTML}</body></html>`;
})()"##;

/// Embedded Node + esbuild runner with virtual in-memory overrides, fixture mocks, and a
/// faithful React Native-to-DOM runtime shim so real screens compile directly from source
/// with zero emulator and zero edits to the user's git working tree.
const ESBUILD_RUNNER_CJS: &str = r##"
'use strict';
const fs = require('fs');
const path = require('path');

const cfgPath = process.argv[2];
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const esbuild = require(cfg.esbuildDir);

const repoRoot = path.resolve(cfg.repoRoot);
const fileOverrides = new Map();
for (const [rel, code] of Object.entries(cfg.fileOverrides || {})) {
  const abs = path.resolve(repoRoot, rel);
  fileOverrides.set(abs, String(code));
  fileOverrides.set(rel.replace(/\\/g, '/'), String(code));
}

const moduleMocks = new Map();
for (const [spec, code] of Object.entries(cfg.moduleMocks || {})) {
  moduleMocks.set(spec, String(code));
  if (spec.startsWith('.') || spec.includes('/')) {
    const abs = path.resolve(repoRoot, spec);
    moduleMocks.set(abs, String(code));
  }
}

const knownTtfIcons = new Set();
for (const rel of [
  'node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json',
  'node_modules/react-native-vector-icons/glyphmaps/Ionicons.json',
]) {
  const gp = path.join(repoRoot, rel);
  if (fs.existsSync(gp)) {
    try {
      for (const k of Object.keys(JSON.parse(fs.readFileSync(gp, 'utf8')))) knownTtfIcons.add(k);
    } catch {}
    break;
  }
}

const discoveredIcons = new Set();
function scanIconsInSource(src) {
  if (!src) return;
  let m;
  const reAttr = /(?:icon|activeIcon|inactiveIcon|iconName|active|inactive)\s*[:=]\s*["']([a-z0-9][a-z0-9_:-]{1,47})["']/g;
  while ((m = reAttr.exec(src)) !== null) discoveredIcons.add(m[1]);
  const reTag = /<(Ionicons|MaterialIcons|Feather|FontAwesome|MaterialCommunityIcons)\b[^>]*?\bname\s*=\s*["']([A-Za-z0-9_-]{2,48})["']/g;
  while ((m = reTag.exec(src)) !== null) discoveredIcons.add(`${m[1]}:${m[2]}`);
  if (knownTtfIcons.size > 0) {
    const reQuoted = /["']([a-z0-9]+-[a-z0-9-]+)["']/g;
    while ((m = reQuoted.exec(src)) !== null) {
      if (knownTtfIcons.has(m[1])) discoveredIcons.add(m[1]);
    }
  }
  const reLucide = /import\s*\{([^}]+)\}\s*from\s*['"]lucide-[^'"]+['"]/g;
  while ((m = reLucide.exec(src)) !== null) {
    for (const part of m[1].split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+/)[0];
      if (name && /^[A-Z]/.test(name) && name !== 'LucideIcon') {
        discoveredIcons.add(`Lucide:${name}`);
      }
    }
  }
}

function resolveWithExtensions(basePath) {
  const exts = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json'];
  for (const ext of exts) {
    const p = basePath + ext;
    if (fileOverrides.has(p) || moduleMocks.has(p) || (fs.existsSync(p) && fs.statSync(p).isFile())) return p;
  }
  for (const idx of ['index.tsx', 'index.ts', 'index.jsx', 'index.js']) {
    const p = path.join(basePath, idx);
    if (fileOverrides.has(p) || moduleMocks.has(p) || (fs.existsSync(p) && fs.statSync(p).isFile())) return p;
  }
  return null;
}

const RN_SHIM_SOURCE = `
import React from 'react';

const UNITLESS = new Set([
  'flex','flexGrow','flexShrink','opacity','zIndex','fontWeight','aspectRatio','order','lineHeight'
]);

export function flattenStyle(input) {
  if (!input) return {};
  if (Array.isArray(input)) {
    const out = {};
    for (const item of input) {
      if (item) Object.assign(out, flattenStyle(item));
    }
    return out;
  }
  return typeof input === 'object' ? { ...input } : {};
}

export function rnStyleToCss(input, isText = false) {
  const raw = flattenStyle(input);
  const css = {};
  if (!isText) {
    css.display = 'flex';
    css.flexDirection = 'column';
    css.boxSizing = 'border-box';
    css.position = 'relative';
  }
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'paddingHorizontal') { css.paddingLeft = v; css.paddingRight = v; continue; }
    if (k === 'paddingVertical') { css.paddingTop = v; css.paddingBottom = v; continue; }
    if (k === 'marginHorizontal') { css.marginLeft = v; css.marginRight = v; continue; }
    if (k === 'marginVertical') { css.marginTop = v; css.marginBottom = v; continue; }
    if (k === 'paddingStart') { css.paddingInlineStart = v; continue; }
    if (k === 'paddingEnd') { css.paddingInlineEnd = v; continue; }
    if (k === 'marginStart') { css.marginInlineStart = v; continue; }
    if (k === 'marginEnd') { css.marginInlineEnd = v; continue; }
    if (k === 'shadowColor' || k === 'shadowOffset' || k === 'shadowOpacity' || k === 'shadowRadius' || k === 'elevation') {
      continue;
    }
    if (k === 'transform' && Array.isArray(v)) {
      css.transform = v.map((entry) => {
        const [tk, tv] = Object.entries(entry)[0] || [];
        if (!tk) return '';
        if (typeof tv === 'number' && (tk.startsWith('translate') || tk === 'perspective')) return tk + '(' + tv + 'px)';
        return tk + '(' + tv + ')';
      }).join(' ');
      continue;
    }
    if (k === 'lineHeight' && typeof v === 'number') {
      css.lineHeight = v + 'px';
      continue;
    }
    if (typeof v === 'number' && !UNITLESS.has(k)) {
      css[k] = v + 'px';
    } else {
      css[k] = v;
    }
  }
  if (raw.borderWidth && !raw.borderStyle) css.borderStyle = 'solid';
  if (raw.borderTopWidth && !raw.borderTopStyle) css.borderTopStyle = 'solid';
  if (raw.borderBottomWidth && !raw.borderBottomStyle) css.borderBottomStyle = 'solid';
  if (raw.borderLeftWidth && !raw.borderLeftStyle) css.borderLeftStyle = 'solid';
  if (raw.borderRightWidth && !raw.borderRightStyle) css.borderRightStyle = 'solid';
  if (raw.shadowRadius || raw.elevation) {
    const r = raw.shadowRadius || (raw.elevation * 2) || 6;
    const y = (raw.shadowOffset && raw.shadowOffset.height) || Math.ceil((raw.elevation || 2) / 2);
    const op = raw.shadowOpacity != null ? raw.shadowOpacity : 0.14;
    css.boxShadow = '0 ' + y + 'px ' + (r * 2) + 'px rgba(0,0,0,' + op + ')';
  }
  return css;
}

export const StyleSheet = {
  create: (styles) => styles,
  flatten: flattenStyle,
  hairlineWidth: 1,
  absoluteFill: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  absoluteFillObject: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
  compose: (a, b) => [a, b],
};

export const Platform = {
  OS: 'ios',
  Version: '18.0',
  isPad: false,
  select: (obj) => (obj && ('ios' in obj ? obj.ios : 'default' in obj ? obj.default : obj.web)),
};

export const Dimensions = {
  get: () => ({
    width: (window.__HARPIA_VIEWPORT__ && window.__HARPIA_VIEWPORT__.width) || 390,
    height: (window.__HARPIA_VIEWPORT__ && window.__HARPIA_VIEWPORT__.height) || 844,
    scale: 2,
    fontScale: 1,
  }),
  addEventListener: () => ({ remove: () => {} }),
};

export function useWindowDimensions() {
  return Dimensions.get();
}

export function useColorScheme() {
  const [scheme, setScheme] = React.useState(window.__HARPIA_CURRENT_THEME__ || 'light');
  React.useEffect(() => {
    const fn = (next) => setScheme(next);
    if (window.__HARPIA_THEME_LISTENERS__) window.__HARPIA_THEME_LISTENERS__.add(fn);
    return () => {
      if (window.__HARPIA_THEME_LISTENERS__) window.__HARPIA_THEME_LISTENERS__.delete(fn);
    };
  }, []);
  return scheme;
}

export const Appearance = {
  getColorScheme: () => window.__HARPIA_CURRENT_THEME__ || 'light',
  setColorScheme: () => {},
  addChangeListener: (fn) => {
    const wrapped = (next) => fn({ colorScheme: next });
    if (window.__HARPIA_THEME_LISTENERS__) window.__HARPIA_THEME_LISTENERS__.add(wrapped);
    return { remove: () => window.__HARPIA_THEME_LISTENERS__ && window.__HARPIA_THEME_LISTENERS__.delete(wrapped) };
  },
};

export const PixelRatio = {
  get: () => 2,
  getFontScale: () => 1,
  roundToNearestPixel: (n) => Math.round(n * 2) / 2,
};

export const I18nManager = { isRTL: false, allowRTL: () => {}, forceRTL: () => {} };
export const Keyboard = { dismiss: () => {}, addListener: () => ({ remove: () => {} }) };
export const Linking = { openURL: async () => {}, canOpenURL: async () => true, addEventListener: () => ({ remove: () => {} }), getInitialURL: async () => null };
export const Alert = { alert: () => {} };
export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, announceForAccessibility: () => {}, addEventListener: () => ({ remove: () => {} }) };
export const AppState = { currentState: 'active', addEventListener: () => ({ remove: () => {} }) };
export const BackHandler = { addEventListener: () => ({ remove: () => {} }), exitApp: () => {} };
export const InteractionManager = { runAfterInteractions: (fn) => { if (typeof fn === 'function') fn(); return { cancel: () => {} }; } };
export const LayoutAnimation = { configureNext: () => {}, Presets: { easeInEaseOut: {}, linear: {}, spring: {} } };
export const UIManager = { setLayoutAnimationEnabledExperimental: () => {} };
export const Vibration = { vibrate: () => {}, cancel: () => {} };
export const Share = { share: async () => ({ action: 'dismissedAction' }) };

export const View = React.forwardRef(function View({ style, testID, accessibilityLabel, children, ...rest }, ref) {
  return React.createElement('div', {
    ref,
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    style: rnStyleToCss(style, false),
  }, children);
});

export const SafeAreaView = View;
export const KeyboardAvoidingView = View;

export const Text = React.forwardRef(function Text({ style, numberOfLines, testID, onPress, children }, ref) {
  const css = rnStyleToCss(style, true);
  if (numberOfLines === 1) {
    css.overflow = 'hidden';
    css.textOverflow = 'ellipsis';
    css.whiteSpace = 'nowrap';
  } else if (numberOfLines > 1) {
    css.display = '-webkit-box';
    css.WebkitLineClamp = numberOfLines;
    css.WebkitBoxOrient = 'vertical';
    css.overflow = 'hidden';
  }
  return React.createElement('span', {
    ref,
    'data-testid': testID,
    onClick: onPress,
    style: { display: css.display || 'inline-block', margin: 0, ...css },
  }, children);
});

export const Pressable = React.forwardRef(function Pressable({
  style, onPress, disabled, testID, accessibilityLabel, children,
}, ref) {
  const [pressed, setPressed] = React.useState(false);
  const resolvedStyle = typeof style === 'function' ? style({ pressed }) : style;
  const resolvedChildren = typeof children === 'function' ? children({ pressed }) : children;
  const css = rnStyleToCss(resolvedStyle, false);
  css.cursor = disabled ? 'not-allowed' : 'pointer';
  css.userSelect = 'none';
  return React.createElement('div', {
    ref,
    role: 'button',
    tabIndex: disabled ? -1 : 0,
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    onClick: disabled ? undefined : onPress,
    onMouseDown: () => !disabled && setPressed(true),
    onMouseUp: () => setPressed(false),
    onMouseLeave: () => setPressed(false),
    style: css,
  }, resolvedChildren);
});

export const TouchableOpacity = Pressable;
export const TouchableHighlight = Pressable;
export const TouchableWithoutFeedback = Pressable;

export const ScrollView = React.forwardRef(function ScrollView({
  style, contentContainerStyle, horizontal, testID, children,
}, ref) {
  const outer = rnStyleToCss(style, false);
  outer.overflowX = horizontal ? 'auto' : 'hidden';
  outer.overflowY = horizontal ? 'hidden' : 'auto';
  outer.WebkitOverflowScrolling = 'touch';
  const inner = rnStyleToCss(contentContainerStyle, false);
  if (horizontal) inner.flexDirection = 'row';
  return React.createElement('div', { ref, 'data-testid': testID, style: outer },
    React.createElement('div', { style: inner }, children)
  );
});

function renderMaybeComponent(comp) {
  if (!comp) return null;
  if (React.isValidElement(comp)) return comp;
  if (typeof comp === 'function') return React.createElement(comp);
  return comp;
}

export const FlatList = React.forwardRef(function FlatList({
  data = [], renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ListFooterComponent,
  ItemSeparatorComponent, style, contentContainerStyle, horizontal, testID,
}, ref) {
  const list = Array.isArray(data) ? data : [];
  const items = list.length > 0
    ? list.map((item, index) => {
        const key = keyExtractor ? keyExtractor(item, index) : String(index);
        const node = renderItem ? renderItem({ item, index, separators: { highlight() {}, unhighlight() {}, updateProps() {} } }) : null;
        return React.createElement(React.Fragment, { key },
          node,
          index < list.length - 1 ? renderMaybeComponent(ItemSeparatorComponent) : null
        );
      })
    : renderMaybeComponent(ListEmptyComponent);

  return React.createElement(ScrollView, { ref, style, contentContainerStyle, horizontal, testID },
    renderMaybeComponent(ListHeaderComponent),
    items,
    renderMaybeComponent(ListFooterComponent)
  );
});

export const SectionList = FlatList;

export const Image = React.forwardRef(function Image({ source, style, resizeMode, testID }, ref) {
  const uri = typeof source === 'string' ? source : (source && source.uri) || '';
  const css = rnStyleToCss(style, false);
  css.objectFit = resizeMode === 'contain' ? 'contain' : 'cover';
  if (!uri) return React.createElement('div', { ref, 'data-testid': testID, style: css });
  return React.createElement('img', { ref, src: uri, alt: '', 'data-testid': testID, style: css });
});

export const TextInput = React.forwardRef(function TextInput({
  value, defaultValue, onChangeText, placeholder, placeholderTextColor, style, multiline, editable = true, testID,
}, ref) {
  const css = rnStyleToCss(style, true);
  css.outline = 'none';
  css.background = css.backgroundColor || 'transparent';
  const tag = multiline ? 'textarea' : 'input';
  return React.createElement(tag, {
    ref,
    value,
    defaultValue,
    placeholder,
    disabled: !editable,
    'data-testid': testID,
    onChange: (e) => onChangeText && onChangeText(e.target.value),
    style: css,
  });
});

export function ActivityIndicator({ size = 'small', color = '#2563eb', style }) {
  const px = size === 'large' ? 28 : (typeof size === 'number' ? size : 18);
  const css = rnStyleToCss(style, false);
  return React.createElement('span', {
    className: 'harpia-rn-spinner',
    style: { width: px + 'px', height: px + 'px', color, ...css },
  });
}

export function RefreshControl() { return null; }
export function StatusBar() { return null; }
StatusBar.currentHeight = 47;
StatusBar.setBarStyle = () => {};
StatusBar.setBackgroundColor = () => {};
export function Switch({ value, onValueChange }) {
  return React.createElement('input', {
    type: 'checkbox',
    checked: Boolean(value),
    onChange: (e) => onValueChange && onValueChange(e.target.checked),
  });
}
export function Modal({ visible, children }) {
  if (!visible) return null;
  return React.createElement('div', {
    style: { position: 'absolute', inset: 0, zIndex: 50, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center' },
  }, children);
}

class AnimatedValue {
  constructor(v) { this._v = v; }
  setValue(v) { this._v = v; }
  interpolate() { return this._v; }
}
export const Animated = {
  Value: AnimatedValue,
  View,
  Text,
  ScrollView,
  Image,
  createAnimatedComponent: (C) => C,
  timing: () => ({ start: (cb) => cb && cb({ finished: true }), stop: () => {} }),
  spring: () => ({ start: (cb) => cb && cb({ finished: true }), stop: () => {} }),
  parallel: () => ({ start: (cb) => cb && cb({ finished: true }), stop: () => {} }),
  sequence: () => ({ start: (cb) => cb && cb({ finished: true }), stop: () => {} }),
  loop: () => ({ start: () => {}, stop: () => {} }),
};
export const Easing = { linear: (t) => t, ease: (t) => t, bezier: () => (t) => t, out: (f) => f, in: (f) => f, inOut: (f) => f };
export default {
  StyleSheet, Platform, Dimensions, useWindowDimensions, useColorScheme, Appearance, PixelRatio,
  I18nManager, Keyboard, Linking, Alert, AccessibilityInfo, AppState, BackHandler,
  InteractionManager, LayoutAnimation, UIManager, Vibration, Share,
  View, SafeAreaView, KeyboardAvoidingView, Text, Pressable, TouchableOpacity, TouchableHighlight,
  TouchableWithoutFeedback, ScrollView, FlatList, SectionList, Image, TextInput, ActivityIndicator,
  RefreshControl, StatusBar, Switch, Modal, Animated, Easing,
};
`;

const EXPO_VECTOR_ICONS_SHIM = `
import React from 'react';
function makeIconPack() {
  return function VectorIcon({ name, size = 20, color = 'currentColor', style }) {
    const safeName = String(name || 'ellipse-outline').replace(/[^a-zA-Z0-9_-]/g, '');
    return React.createElement('svg', {
      width: size,
      height: size,
      'aria-hidden': 'true',
      style: { display: 'inline-block', flexShrink: 0, color, verticalAlign: 'middle', ...(Array.isArray(style) ? Object.assign({}, ...style) : style) },
    }, React.createElement('use', { href: '#ic-' + safeName }));
  };
}
export const Ionicons = makeIconPack();
export const MaterialIcons = makeIconPack();
export const MaterialCommunityIcons = makeIconPack();
export const Feather = makeIconPack();
export const FontAwesome = makeIconPack();
export const FontAwesome5 = makeIconPack();
export const FontAwesome6 = makeIconPack();
export const AntDesign = makeIconPack();
export const Entypo = makeIconPack();
export const Octicons = makeIconPack();
export default { Ionicons, MaterialIcons, MaterialCommunityIcons, Feather, FontAwesome, FontAwesome5, FontAwesome6, AntDesign, Entypo, Octicons };
`;

function buildLucideShimSource() {
  const names = new Set([
    'Package','Home','House','Settings','Bell','Search','Check','X','Plus','Minus','ChevronRight',
    'ChevronLeft','ChevronDown','ChevronUp','Calendar','CalendarClock','Clock','Mail','MessageSquare',
    'MessageCircle','Users','User','ShieldCheck','FileText','FileSignature','ClipboardCheck','Building2',
    'SquareCheckBig','TriangleAlert','LifeBuoy','Lightbulb','Megaphone','PencilRuler','PhoneCall',
    'Receipt','RotateCcw','Video','Wrench','Banknote','Ellipsis','MoreHorizontal','Camera','Image',
  ]);
  for (const rel of ['node_modules/lucide-react-native/dist/esm/icons', 'node_modules/lucide-react/dist/esm/icons']) {
    const dir = path.join(repoRoot, rel);
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.js')) continue;
        const stem = f.slice(0, -3);
        const pascal = stem.split('-').map((p) => p ? p[0].toUpperCase() + p.slice(1) : '').join('');
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(pascal)) names.add(pascal);
      }
      break;
    }
  }
  const lines = [
    "import React from 'react';",
    "function makeLucide(name) {",
    "  return function LucideIcon({ size = 20, color = 'currentColor', strokeWidth = 2, style }) {",
    "    return React.createElement('svg', {",
    "      width: size, height: size, 'aria-hidden': 'true',",
    "      style: { display: 'inline-block', flexShrink: 0, color, verticalAlign: 'middle', ...(Array.isArray(style) ? Object.assign({}, ...style) : (style || {})) },",
    "    }, React.createElement('use', { href: '#ic-' + name }));",
    "  };",
    "}",
  ];
  for (const name of names) {
    lines.push(`export const ${name} = makeLucide(${JSON.stringify(name)});`);
  }
  return lines.join('\n');
}

const SAFE_AREA_SHIM = `
import React from 'react';
import { View } from 'react-native';
const DEFAULT_INSETS = { top: 47, bottom: 34, left: 0, right: 0 };
export function useSafeAreaInsets() { return DEFAULT_INSETS; }
export function useSafeAreaFrame() {
  return {
    x: 0,
    y: 0,
    width: (window.__HARPIA_VIEWPORT__ && window.__HARPIA_VIEWPORT__.width) || 390,
    height: (window.__HARPIA_VIEWPORT__ && window.__HARPIA_VIEWPORT__.height) || 844,
  };
}
export function SafeAreaProvider({ children }) { return React.createElement(React.Fragment, null, children); }
export const SafeAreaView = View;
export const SafeAreaInsetsContext = React.createContext(DEFAULT_INSETS);
`;

const NAVIGATION_SHIM = `
import React from 'react';
const noopNav = {
  navigate: () => {},
  push: () => {},
  goBack: () => {},
  setOptions: () => {},
  canGoBack: () => false,
  getParent: () => null,
  addListener: () => () => {},
  emit: () => ({ defaultPrevented: false }),
};
export function useNavigation() { return noopNav; }
export function useRoute() { return { key: 'preview', name: 'Preview', params: {} }; }
export function useFocusEffect() {}
export function useIsFocused() { return true; }
export function useNavigationState(sel) { return sel ? sel({ index: 0, routes: [{ name: 'Preview' }] }) : undefined; }
export function NavigationContainer({ children }) { return React.createElement(React.Fragment, null, children); }
export const CommonActions = { navigate: () => ({}) };
`;

const BOTTOM_SHEET_SHIM = `
import React from 'react';
import { View, ScrollView, FlatList } from 'react-native';
export const BottomSheetModal = React.forwardRef(function BottomSheetModal(_props, ref) {
  React.useImperativeHandle(ref, () => ({ present() {}, dismiss() {}, close() {}, snapToIndex() {} }));
  return null;
});
export const BottomSheetModalProvider = ({ children }) => React.createElement(React.Fragment, null, children);
export const BottomSheetView = View;
export const BottomSheetScrollView = ScrollView;
export const BottomSheetFlatList = FlatList;
export const BottomSheetBackdrop = () => null;
export default BottomSheetModal;
`;

const GENERIC_NOOP_SHIM = `
import React from 'react';
import { View, Text, ScrollView, Image } from 'react-native';
export const GestureHandlerRootView = View;
export const ImageBackground = View;
export const ExpoImage = Image;
export const LinearGradient = View;
export const StatusBar = () => null;
export const impactAsync = async () => {};
export const notificationAsync = async () => {};
export const selectionAsync = async () => {};
export const ImpactFeedbackStyle = { Light: 'light', Medium: 'medium', Heavy: 'heavy' };
export const NotificationFeedbackType = { Success: 'success', Warning: 'warning', Error: 'error' };
export const useSharedValue = (v) => ({ value: v });
export const useAnimatedStyle = (fn) => (typeof fn === 'function' ? fn() : {});
export const withTiming = (v) => v;
export const withSpring = (v) => v;
export const FadeIn = {};
export const FadeOut = {};
export const Layout = {};
export const getItem = async () => null;
export const setItem = async () => {};
export const removeItem = async () => {};
export const useNetInfo = () => ({ isConnected: true, isInternetReachable: true });
export const addEventListener = () => () => {};
export const fetch = async () => ({ isConnected: true, isInternetReachable: true });
export default {
  View, Text, ScrollView, Image,
  getItem, setItem, removeItem,
  impactAsync, notificationAsync, selectionAsync,
  ImpactFeedbackStyle, NotificationFeedbackType,
  useNetInfo, addEventListener, fetch,
};
`;

const AUTO_NATIVE_STUB_SHIM = `
import React from 'react';
const stubFn = function HarpiaAutoStub(props) {
  if (props && typeof props === 'object' && 'children' in props) {
    return React.createElement(React.Fragment, null, props.children);
  }
  return null;
};
const deepProxy = new Proxy(stubFn, {
  get(_t, prop) {
    if (prop === '__esModule') return true;
    if (prop === 'default') return deepProxy;
    if (prop === 'then') return undefined;
    return deepProxy;
  },
  apply() { return null; },
  construct() { return deepProxy; },
});
module.exports = deepProxy;
`;

function slugifyPathJs(relPath) {
  const base = path.basename(relPath).replace(/\.(tsx|ts|jsx|js)$/i, '').replace(/\.(screen|component|page)$/i, '');
  return base.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'component';
}

function buildOverrideProxySource(rawKey, code, relPath) {
  const regionId = slugifyPathJs(relPath);
  const exportsFound = new Set();
  let hasDefault = false;
  let m;
  const reDecl = /export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((m = reDecl.exec(code)) !== null) exportsFound.add(m[1]);
  const reNamed = /export\s*\{([^}]+)\}/g;
  while ((m = reNamed.exec(code)) !== null) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const asParts = cleaned.split(/\s+as\s+/);
      const outName = (asParts[1] || asParts[0]).trim();
      if (outName === 'default') hasDefault = true;
      else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(outName)) exportsFound.add(outName);
    }
  }
  if (/export\s+default\b/.test(code)) hasDefault = true;

  const lines = [
    `import * as __Raw from ${JSON.stringify('harpia-override-raw:' + rawKey)};`,
    `import React from 'react';`,
    `function __harpiaWrapComp(Comp) {`,
    `  if (typeof Comp !== 'function' && !(Comp && typeof Comp === 'object' && Comp.$$typeof)) return Comp;`,
    `  const Wrapped = React.forwardRef(function HarpiaOverrideBoundary(props, ref) {`,
    `    const nextProps = ref ? Object.assign({}, props, { ref }) : props;`,
    `    return React.createElement('div', {`,
    `      'data-harpia-region': ${JSON.stringify(regionId)},`,
    `      'data-harpia-changed-region': 'true',`,
    `      'data-harpia-source-file': ${JSON.stringify(relPath)},`,
    `      style: { display: 'contents' },`,
    `    }, React.createElement(Comp, nextProps));`,
    `  });`,
    `  Wrapped.displayName = 'HarpiaOverride(' + (Comp.displayName || Comp.name || ${JSON.stringify(regionId)}) + ')';`,
    `  return Wrapped;`,
    `}`,
  ];
  for (const name of exportsFound) {
    if (/^[A-Z]/.test(name)) {
      lines.push(`export const ${name} = __harpiaWrapComp(__Raw[${JSON.stringify(name)}]);`);
    } else {
      lines.push(`export const ${name} = __Raw[${JSON.stringify(name)}];`);
    }
  }
  if (hasDefault) {
    lines.push(`export default __harpiaWrapComp(__Raw.default);`);
  }
  return lines.join('\n');
}

const harpiaPlugin = {
  name: 'harpia-source-fidelity',
  setup(build) {
    // Pin single React + ReactDOM pair to prevent dual-React hook mismatches
    build.onResolve({ filter: /^react$/ }, () => ({ path: path.join(cfg.reactDir, 'index.js') }));
    build.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: path.join(cfg.reactDir, 'jsx-runtime.js') }));
    build.onResolve({ filter: /^react\/jsx-dev-runtime$/ }, () => ({ path: path.join(cfg.reactDir, 'jsx-dev-runtime.js') }));
    build.onResolve({ filter: /^react-dom$/ }, () => ({ path: path.join(cfg.reactDomDir, 'index.js') }));
    build.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: path.join(cfg.reactDomDir, 'client.js') }));

    build.onResolve({ filter: /^harpia-override-raw:/ }, (args) => ({
      path: args.path.slice('harpia-override-raw:'.length),
      namespace: 'harpia-override-raw',
    }));

    // User-supplied module mocks and virtual in-memory fileOverrides
    build.onResolve({ filter: /.*/ }, (args) => {
      if (moduleMocks.has(args.path)) {
        return { path: args.path, namespace: 'harpia-mock' };
      }
      if (args.path.startsWith('.') && args.resolveDir) {
        const candidate = path.resolve(args.resolveDir, args.path);
        const resolved = resolveWithExtensions(candidate);
        if (resolved && moduleMocks.has(resolved)) {
          return { path: resolved, namespace: 'harpia-mock' };
        }
        const rel = resolved ? path.relative(repoRoot, resolved).replace(/\\/g, '/') : null;
        if (rel && moduleMocks.has(rel)) {
          return { path: rel, namespace: 'harpia-mock' };
        }
        if (rel && moduleMocks.has('./' + rel)) {
          return { path: './' + rel, namespace: 'harpia-mock' };
        }
        // Check virtual in-memory fileOverrides -> wrap exported components for Diff & Spatial Review!
        if (resolved && fileOverrides.has(resolved)) {
          return { path: resolved, namespace: 'harpia-override-proxy' };
        }
        if (rel && fileOverrides.has(rel)) {
          return { path: rel, namespace: 'harpia-override-proxy' };
        }
      }
      return null;
    });

    if (cfg.isReactNative) {
      build.onResolve({ filter: /^react-native$/ }, () => ({ path: 'react-native', namespace: 'harpia-shim' }));
      build.onResolve({ filter: /^@expo\/vector-icons(\/.*)?$/ }, () => ({ path: 'expo-vector-icons', namespace: 'harpia-shim' }));
      build.onResolve({ filter: /^lucide-react-native$/ }, () => ({ path: 'lucide', namespace: 'harpia-shim' }));
      build.onResolve({ filter: /^react-native-safe-area-context$/ }, () => ({ path: 'safe-area', namespace: 'harpia-shim' }));
      build.onResolve({ filter: /^@react-navigation\/.*$/ }, () => ({ path: 'navigation', namespace: 'harpia-shim' }));
      build.onResolve({ filter: /^@gorhom\/bottom-sheet$/ }, () => ({ path: 'bottom-sheet', namespace: 'harpia-shim' }));
      build.onResolve({
        filter: /^(expo-.*|react-native-reanimated|react-native-gesture-handler|react-native-screens|react-native-svg|react-native-keyboard-controller|@react-native-async-storage\/async-storage|@react-native-community\/netinfo|@sentry\/react-native)$/,
      }, () => ({ path: 'generic-noop', namespace: 'harpia-shim' }));
      if (cfg.autoStubNative !== false) {
        build.onResolve({
          filter: /^(react-native-.*|@react-native-.*|@stripe\/stripe-react-native|@config-plugins\/.*|@bacons\/.*|amazon-cognito-identity-js|socket\.io-client|graphql-ws|jssip)$/,
        }, () => ({ path: 'auto-native-stub', namespace: 'harpia-shim' }));
      }
    }

    build.onLoad({ filter: /.*/, namespace: 'harpia-shim' }, (args) => {
      if (args.path === 'react-native') return { contents: RN_SHIM_SOURCE, loader: 'jsx', resolveDir: repoRoot };
      if (args.path === 'expo-vector-icons') return { contents: EXPO_VECTOR_ICONS_SHIM, loader: 'jsx', resolveDir: repoRoot };
      if (args.path === 'lucide') return { contents: buildLucideShimSource(), loader: 'jsx', resolveDir: repoRoot };
      if (args.path === 'safe-area') return { contents: SAFE_AREA_SHIM, loader: 'jsx', resolveDir: repoRoot };
      if (args.path === 'navigation') return { contents: NAVIGATION_SHIM, loader: 'jsx', resolveDir: repoRoot };
      if (args.path === 'bottom-sheet') return { contents: BOTTOM_SHEET_SHIM, loader: 'jsx', resolveDir: repoRoot };
      if (args.path === 'auto-native-stub') return { contents: AUTO_NATIVE_STUB_SHIM, loader: 'jsx', resolveDir: repoRoot };
      return { contents: GENERIC_NOOP_SHIM, loader: 'jsx', resolveDir: repoRoot };
    });

    build.onLoad({ filter: /.*/, namespace: 'harpia-mock' }, (args) => {
      const code = moduleMocks.get(args.path) || '';
      scanIconsInSource(code);
      const absPath = path.isAbsolute(args.path)
        ? args.path
        : (args.path.includes('/') ? path.resolve(repoRoot, args.path) : null);
      return { contents: code, loader: 'tsx', resolveDir: absPath ? path.dirname(absPath) : repoRoot };
    });

    build.onLoad({ filter: /.*/, namespace: 'harpia-override-proxy' }, (args) => {
      const code = fileOverrides.get(args.path) || '';
      const absPath = path.isAbsolute(args.path) ? args.path : path.resolve(repoRoot, args.path);
      const relPath = path.relative(repoRoot, absPath).replace(/\\/g, '/');
      const isComponentFile = /\.(tsx|jsx)$/i.test(relPath) && /export\s+(?:default\s+|async\s+)?(?:function|const|class|\{)/.test(code);
      if (!isComponentFile) {
        scanIconsInSource(code);
        return { contents: code, loader: 'tsx', resolveDir: path.dirname(absPath) };
      }
      return {
        contents: buildOverrideProxySource(args.path, code, relPath),
        loader: 'jsx',
        resolveDir: path.dirname(absPath),
      };
    });

    build.onLoad({ filter: /.*/, namespace: 'harpia-override-raw' }, (args) => {
      const code = fileOverrides.get(args.path) || '';
      scanIconsInSource(code);
      const absPath = path.isAbsolute(args.path) ? args.path : path.resolve(repoRoot, args.path);
      return { contents: code, loader: 'tsx', resolveDir: path.dirname(absPath) };
    });

    // Scan real loaded repo files for icons so the Rust TTF/Lucide extractor pulls exact glyphs
    build.onLoad({ filter: /\.(tsx|ts|jsx|js)$/ }, (args) => {
      if (!args.path.includes('node_modules')) {
        const contents = fs.readFileSync(args.path, 'utf8');
        scanIconsInSource(contents);
        const ext = path.extname(args.path).slice(1);
        return { contents, loader: ext === 'js' ? 'jsx' : ext };
      }
      return null;
    });
  },
};

function buildVirtualEntry() {
  if (cfg.harnessCode && cfg.harnessCode.trim()) {
    return `
import React from 'react';
import { createRoot } from 'react-dom/client';
${cfg.harnessCode}
`;
  }
  const absEntry = path.resolve(repoRoot, cfg.entryFile);
  const relImport = './' + path.relative(repoRoot, absEntry).replace(/\\/g, '/');
  const exp = cfg.exportName ? `Mod[${JSON.stringify(cfg.exportName)}]` : `(Mod.default || Object.values(Mod).find((v) => typeof v === 'function'))`;
  return `
import React from 'react';
import { createRoot } from 'react-dom/client';
import * as Mod from ${JSON.stringify(relImport)};
const Target = ${exp};
class ErrorBoundary extends React.Component {
  constructor(p) { super(p); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  render() {
    if (this.state.err) {
      return React.createElement('div', { className: 'harpia-error-box' }, String(this.state.err && this.state.err.stack || this.state.err));
    }
    return this.props.children;
  }
}
const rootEl = document.getElementById('harpia-root');
if (rootEl && Target) {
  createRoot(rootEl).render(React.createElement(ErrorBoundary, null, React.createElement(Target, {})));
} else if (rootEl) {
  rootEl.innerHTML = '<div class="harpia-error-box">Could not find exported React component in ' + ${JSON.stringify(cfg.entryFile)} + '</div>';
}
`;
}

async function run() {
  const entrySource = buildVirtualEntry();
  scanIconsInSource(entrySource);
  await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: repoRoot,
      sourcefile: '__harpia_entry__.tsx',
      loader: 'tsx',
    },
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    jsx: 'automatic',
    loader: {
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.gif': 'dataurl',
      '.webp': 'dataurl',
      '.svg': 'dataurl',
      '.woff2': 'dataurl',
      '.woff': 'dataurl',
      '.ttf': 'dataurl',
    },
    define: {
      __DEV__: 'false',
      'process.env.NODE_ENV': '"production"',
    },
    plugins: [harpiaPlugin],
    outfile: cfg.outBundlePath,
    logLevel: 'silent',
  });
  fs.writeFileSync(cfg.outMetaPath, JSON.stringify({
    discoveredIcons: Array.from(discoveredIcons).sort(),
  }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"##;

// ---------------------------------------------------------------------------
// 5. Headless Live URL Capture & Visual Layout-Leak Verification
// ---------------------------------------------------------------------------

fn find_playwright_module(search_roots: &[PathBuf]) -> Option<PathBuf> {
    for root in search_roots {
        for pkg in ["playwright", "playwright-core"] {
            let candidate = root.join("node_modules").join(pkg).join("package.json");
            if candidate.is_file() {
                return candidate.parent().map(Path::to_path_buf);
            }
        }
    }
    None
}

fn find_system_chromium() -> Option<PathBuf> {
    let candidates = [
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/usr/bin/brave-browser",
        "/opt/google/chrome/chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
    for c in candidates {
        let p = PathBuf::from(c);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

fn browser_search_roots(workspace_root: &Path) -> Vec<PathBuf> {
    let mut roots = vec![workspace_root.to_path_buf()];
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    if let Some(parent) = workspace_root.parent() {
        roots.push(parent.to_path_buf());
        if let Ok(entries) = fs::read_dir(parent) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() && p.join("node_modules/playwright/package.json").is_file() {
                    roots.push(p);
                }
            }
        }
    }
    if let Some(home) = dirs::home_dir() {
        let bidchex_web = home.join("repos/bidchex-repos/bidchex-frontend");
        if bidchex_web.is_dir() {
            roots.push(bidchex_web);
        }
    }
    roots
}

/// Capture a live running local/web URL (e.g. Angular `http://localhost:4200/...`) into a
/// region-marked self-contained HTML baseline ready for `ui-show` or surgical `ui-explore`.
pub fn capture_live_url(
    workspace_root: &Path,
    params: &UiCaptureUrlParams,
) -> Result<StudioArtifactResult, String> {
    let url = params.url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("captureUrl requires an http:// or https:// URL".to_owned());
    }
    let roots = browser_search_roots(workspace_root);
    let pw_dir = find_playwright_module(&roots).ok_or_else(|| {
        "Playwright not found in workspace node_modules. Use `studio.ui.captureScript` in browser DevTools instead.".to_owned()
    })?;
    let chromium_exe = find_system_chromium();

    let temp_dir = std::env::temp_dir().join(format!("harpia-capture-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).map_err(|e| format!("create capture temp dir: {e}"))?;
    let script_path = temp_dir.join("capture.cjs");
    let cfg_path = temp_dir.join("capture-cfg.json");
    let out_html_path = temp_dir.join("captured.html");

    let cfg = serde_json::json!({
        "playwrightDir": pw_dir.display().to_string(),
        "executablePath": chromium_exe.map(|p| p.display().to_string()),
        "url": url,
        "waitSelector": params.wait_selector,
        "waitMs": params.wait_ms.unwrap_or(500).min(15_000),
        "viewportWidth": params.viewport_width.unwrap_or(1440),
        "viewportHeight": params.viewport_height.unwrap_or(900),
        "captureJs": LIVE_DOM_CAPTURE_JS,
        "outHtmlPath": out_html_path.display().to_string(),
    });
    fs::write(
        &cfg_path,
        serde_json::to_string(&cfg).map_err(|e| format!("serialize capture cfg: {e}"))?,
    )
    .map_err(|e| format!("write capture cfg: {e}"))?;
    fs::write(&script_path, PLAYWRIGHT_CAPTURE_CJS)
        .map_err(|e| format!("write capture script: {e}"))?;

    let output = Command::new("node")
        .arg(&script_path)
        .arg(&cfg_path)
        .output()
        .map_err(|e| format!("spawn node capture failed: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!("live URL capture failed: {}", stderr.trim()));
    }

    let html = fs::read_to_string(&out_html_path)
        .map_err(|e| format!("read captured HTML failed: {e}"))?;
    let _ = fs::remove_dir_all(&temp_dir);

    if let Some(out) = params.out_path.as_deref() {
        let out_path = Path::new(out);
        if let Some(parent) = out_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| format!("create output dir: {e}"))?;
        }
        fs::write(out_path, &html).map_err(|e| format!("write captured HTML: {e}"))?;
    }

    let title = params
        .title
        .clone()
        .unwrap_or_else(|| format!("Captured UI ({url})"));
    Ok(StudioArtifactResult {
        title,
        kind: "ui-show".to_owned(),
        size_bytes: u32::try_from(html.len()).unwrap_or(u32::MAX),
        variant_count: 1,
        extracted_icons: Vec::new(),
        out_path: params.out_path.clone(),
        html,
        shared_message_id: None,
        shared_decision_id: None,
        manifest_json: None,
    })
}

/// Run headless Chromium verification on a compiled `ui-explore` (or `ui-show`) HTML artifact:
/// checks 0 console/page errors, 100% SVG icon symbol resolution, and zero bounding-box layout
/// leaks on untouched locked regions across Baseline (0) and every Variant (1..N).
pub fn verify_explore_artifact(
    workspace_root: &Path,
    params: &UiVerifyExploreParams,
) -> Result<UiVerifyExploreReport, String> {
    let html_content = if let Some(raw) = params.html.as_deref()
        && !raw.trim().is_empty()
    {
        raw.to_owned()
    } else if let Some(p) = params.html_path.as_deref() {
        fs::read_to_string(p).map_err(|e| format!("failed to read htmlPath '{p}': {e}"))?
    } else {
        return Err("either `html` or `htmlPath` is required".to_owned());
    };

    let roots = browser_search_roots(workspace_root);
    let pw_dir = find_playwright_module(&roots).ok_or_else(|| {
        "Playwright not found in workspace node_modules for headless visual verification."
            .to_owned()
    })?;
    let chromium_exe = find_system_chromium();

    let temp_dir = std::env::temp_dir().join(format!("harpia-verify-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&temp_dir).map_err(|e| format!("create verify temp dir: {e}"))?;
    let html_file = temp_dir.join("artifact.html");
    let script_path = temp_dir.join("verify.cjs");
    let cfg_path = temp_dir.join("verify-cfg.json");
    let out_report_path = temp_dir.join("report.json");

    fs::write(&html_file, &html_content).map_err(|e| format!("write temp artifact: {e}"))?;
    let cfg = serde_json::json!({
        "playwrightDir": pw_dir.display().to_string(),
        "executablePath": chromium_exe.map(|p| p.display().to_string()),
        "htmlFile": html_file.display().to_string(),
        "maxDriftPx": params.max_drift_px.unwrap_or(2),
        "outReportPath": out_report_path.display().to_string(),
    });
    fs::write(
        &cfg_path,
        serde_json::to_string(&cfg).map_err(|e| format!("serialize verify cfg: {e}"))?,
    )
    .map_err(|e| format!("write verify cfg: {e}"))?;
    fs::write(&script_path, PLAYWRIGHT_VERIFY_CJS)
        .map_err(|e| format!("write verify script: {e}"))?;

    let output = Command::new("node")
        .arg(&script_path)
        .arg(&cfg_path)
        .output()
        .map_err(|e| format!("spawn node verifier failed: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!("explore verification failed: {}", stderr.trim()));
    }

    let report_raw = fs::read_to_string(&out_report_path)
        .map_err(|e| format!("read verification report failed: {e}"))?;
    let _ = fs::remove_dir_all(&temp_dir);

    serde_json::from_str::<UiVerifyExploreReport>(&report_raw)
        .map_err(|e| format!("parse verification report failed: {e}"))
}

const PLAYWRIGHT_CAPTURE_CJS: &str = r##"
'use strict';
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { chromium } = require(cfg.playwrightDir);

(async () => {
  const launchOpts = cfg.executablePath ? { executablePath: cfg.executablePath } : {};
  const browser = await chromium.launch(launchOpts);
  try {
    const page = await browser.newPage({
      viewport: { width: cfg.viewportWidth || 1440, height: cfg.viewportHeight || 900 },
    });
    await page.goto(cfg.url, { waitUntil: 'networkidle', timeout: 25000 }).catch(() =>
      page.goto(cfg.url, { waitUntil: 'load', timeout: 25000 })
    );
    if (cfg.waitSelector) {
      await page.waitForSelector(cfg.waitSelector, { timeout: 10000 }).catch(() => {});
    }
    if (cfg.waitMs > 0) await page.waitForTimeout(cfg.waitMs);
    const captured = await page.evaluate((script) => eval(script), cfg.captureJs);
    fs.writeFileSync(cfg.outHtmlPath, String(captured || ''), 'utf8');
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"##;

const PLAYWRIGHT_VERIFY_CJS: &str = r##"
'use strict';
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { chromium } = require(cfg.playwrightDir);

async function inspectFrame(frameOrPage, label) {
  return frameOrPage.evaluate((lbl) => {
    const definedSymbols = new Set(Array.from(document.querySelectorAll('svg symbol')).map((s) => '#' + s.id));
    const unresolved = [];
    for (const u of document.querySelectorAll('svg use')) {
      const href = u.getAttribute('href') || u.getAttribute('xlink:href') || '';
      if (href.startsWith('#') && !definedSymbols.has(href)) {
        unresolved.push(`${lbl}: unresolved icon ${href}`);
      }
    }
    const lockedRects = {};
    for (const el of document.querySelectorAll('[data-harpia-region]')) {
      if (el.getAttribute('data-harpia-changed-region') === 'true') continue;
      if (el.closest('[data-harpia-changed-region="true"]')) continue;
      const rid = el.getAttribute('data-harpia-region');
      if (!rid || lockedRects[rid]) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        lockedRects[rid] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      }
    }
    return { unresolved, lockedRects };
  }, label);
}

(async () => {
  const launchOpts = cfg.executablePath ? { executablePath: cfg.executablePath } : {};
  const browser = await chromium.launch(launchOpts);
  const consoleErrors = [];
  const unresolvedIcons = [];
  const layoutLeaks = [];
  let variantsChecked = 0;

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 920 } });
    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push('console.error: ' + m.text()); });

    await page.goto('file://' + cfg.htmlFile, { waitUntil: 'load' });
    await page.waitForTimeout(350);

    const frameCount = await page.locator('iframe.variant-frame').count();
    if (frameCount === 0) {
      variantsChecked = 1;
      const info = await inspectFrame(page, 'ui-show');
      unresolvedIcons.push(...info.unresolved);
    } else {
      const buttons = await page.locator('.picker-btn[data-variant]').all();
      let baselineRects = null;
      const maxDrift = Number(cfg.maxDriftPx || 2);

      for (const btn of buttons) {
        const vNum = await btn.getAttribute('data-variant');
        const label = (await btn.innerText()).replace(/\s+/g, ' ').trim();
        await btn.click();
        await page.waitForTimeout(220);
        const activeFrameEl = await page.locator('iframe.variant-frame.active').elementHandle();
        const frame = activeFrameEl ? await activeFrameEl.contentFrame() : null;
        if (!frame) continue;
        variantsChecked += 1;
        const info = await inspectFrame(frame, label);
        unresolvedIcons.push(...info.unresolved);
        if (vNum === '0') {
          baselineRects = info.lockedRects;
        } else if (baselineRects) {
          for (const [rid, baseR] of Object.entries(baselineRects)) {
            const curR = info.lockedRects[rid];
            if (!curR) continue;
            const dx = Math.abs(curR.x - baseR.x);
            const dy = Math.abs(curR.y - baseR.y);
            const dw = Math.abs(curR.w - baseR.w);
            const dh = Math.abs(curR.h - baseR.h);
            if (Math.max(dx, dy, dw, dh) > maxDrift) {
              layoutLeaks.push(`${label}: locked region '${rid}' shifted (dx=${dx}px, dy=${dy}px, dw=${dw}px, dh=${dh}px)`);
            }
          }
        }
      }
    }
  } finally {
    await browser.close();
  }

  const passed = consoleErrors.length === 0 && unresolvedIcons.length === 0 && layoutLeaks.length === 0;
  const summary = passed
    ? `PASS: ${variantsChecked} variant(s) verified with 0 JS errors, 0 unresolved icons, and 0 layout leaks.`
    : `FAIL: ${consoleErrors.length} JS error(s), ${unresolvedIcons.length} unresolved icon(s), ${layoutLeaks.length} layout leak(s).`;
  fs.writeFileSync(cfg.outReportPath, JSON.stringify({
    passed,
    variantsChecked,
    consoleErrors,
    unresolvedIcons,
    layoutLeaks,
    summary,
  }));
})().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn region_patch_preserves_locked_regions_byte_for_byte_and_rejects_violations() {
        let base = r#"<!DOCTYPE html>
<html>
<head><title>Packages</title></head>
<body>
<!-- @harpia-region:app-header -->
<header class="hdr">Packages · Oak Creek HOA</header>
<!-- @/harpia-region:app-header -->
<!-- @harpia-region:package-row -->
<article class="card">Original Card</article>
<!-- @/harpia-region:package-row -->
<!-- @harpia-region:floating-tab-bar -->
<nav class="tabs">Home · Packages · Chat</nav>
<!-- @/harpia-region:floating-tab-bar -->
</body>
</html>"#;

        let mut patches = BTreeMap::new();
        patches.insert(
            "package-row".to_owned(),
            "<article class=\"card-v2\">Redesigned Card</article>".to_owned(),
        );

        let patched = apply_region_patches(
            base,
            &["package-row".to_owned()],
            &patches,
            Some(".card-v2 { border-color: #2563eb; }"),
            "Compact Row",
        );
        assert!(patched.is_ok());
        if let Ok((html, changed)) = patched {
            assert_eq!(changed, vec!["package-row".to_owned()]);
            assert!(html.contains("<header class=\"hdr\">Packages · Oak Creek HOA</header>"));
            assert!(html.contains("<nav class=\"tabs\">Home · Packages · Chat</nav>"));
            assert!(html.contains("Redesigned Card"));
            assert!(html.contains("data-harpia-changed-region=\"true\""));
            assert!(html.contains(".card-v2 { border-color: #2563eb; }"));
            // Untouched regions verify cleanly against baseHtml
            let lock_ok =
                verify_region_lock(base, &html, &["package-row".to_owned()], "Compact Row");
            assert!(lock_ok.is_ok());
        }

        // Negative control: attempting to patch a locked region MUST fail closed!
        let mut illegal_patches = BTreeMap::new();
        illegal_patches.insert(
            "app-header".to_owned(),
            "<header>Hijacked Header</header>".to_owned(),
        );
        let denied = apply_region_patches(
            base,
            &["package-row".to_owned()],
            &illegal_patches,
            None,
            "Drifted Variant",
        );
        assert!(denied.is_err());
        assert!(denied.err().unwrap_or_default().contains("app-header"));

        // Negative control: full HTML variant that silently alters a locked region MUST fail closed!
        let drifted_full = base
            .replace("Original Card", "New Card")
            .replace("Oak Creek HOA", "Changed Header");
        let lock_err = verify_region_lock(
            base,
            &drifted_full,
            &["package-row".to_owned()],
            "Full HTML Drift",
        );
        assert!(lock_err.is_err());
        assert!(lock_err.err().unwrap_or_default().contains("app-header"));
    }

    #[test]
    fn inspect_extracts_real_bidchex_mobile_tokens_components_and_icons() {
        let mobile_repo = Path::new("/home/jpster/repos/bidchex-repos/bidchex-mobile");
        if !mobile_repo
            .join("src/features/packages/screens/packages-list.screen.tsx")
            .is_file()
        {
            return;
        }
        let bp = inspect_ui_source(
            mobile_repo,
            &UiInspectParams {
                workspace_id: None,
                repo_path: Some(mobile_repo.display().to_string()),
                entry_file: "src/features/packages/screens/packages-list.screen.tsx".to_owned(),
                extra_files: vec!["src/features/navigation/floating-tab-bar.tsx".to_owned()],
                max_depth: Some(3),
            },
        );
        assert!(bp.is_ok());
        if let Ok(bp) = bp {
            assert_eq!(bp.framework, "react-native-expo");
            assert_eq!(
                bp.light_tokens.get("background").map(String::as_str),
                Some("#f7f7f8")
            );
            assert_eq!(
                bp.light_tokens.get("surfaceElevated").map(String::as_str),
                Some("#ffffff")
            );
            assert_eq!(bp.radii.get("xs").map(String::as_str), Some("4"));
            assert!(bp.region_ids.contains(&"packages-list".to_owned()));
            assert!(bp.region_ids.contains(&"package-row".to_owned()));
            assert!(bp.region_ids.contains(&"compact-card".to_owned()));
            assert!(bp.region_ids.contains(&"app-header".to_owned()));
            assert!(bp.region_ids.contains(&"floating-tab-bar".to_owned()));
            assert!(bp.all_icons.iter().any(|ic| ic.contains("cube-outline")));
            assert!(bp.generated_css_tokens.contains(".app-light"));
            assert!(bp.generated_css_tokens.contains(".app-dark"));
        }
    }

    #[test]
    fn inspect_extracts_real_bidchex_frontend_angular_screen() {
        let web_repo = Path::new("/home/jpster/repos/bidchex-repos/bidchex-frontend");
        let entry =
            "src/app/features/dashboard/components/tabs/packages-tab/packages-tab.component.ts";
        if !web_repo.join(entry).is_file() {
            return;
        }
        let bp = inspect_ui_source(
            web_repo,
            &UiInspectParams {
                workspace_id: None,
                repo_path: Some(web_repo.display().to_string()),
                entry_file: entry.to_owned(),
                extra_files: Vec::new(),
                max_depth: Some(2),
            },
        );
        assert!(bp.is_ok());
        if let Ok(bp) = bp {
            assert_eq!(bp.framework, "angular");
            assert!(bp.region_ids.contains(&"packages-tab".to_owned()));
            assert!(!bp.components[0].style_summary.is_empty());
        }
    }
}
