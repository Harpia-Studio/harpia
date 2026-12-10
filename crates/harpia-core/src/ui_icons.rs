//! Pure-Rust production vector icon extractor for Harpia Native UI Studio.
//!
//! Extracts exact `<symbol>` SVG definitions directly from a project's `node_modules`:
//! 1. TrueType icon fonts (`.ttf` + `glyphmaps/<Pack>.json`) from `@expo/vector-icons` and
//!    `react-native-vector-icons` (Ionicons, MaterialIcons, MaterialCommunityIcons, Feather,
//!    FontAwesome, AntDesign, Entypo, Octicons, etc.) — pure safe Rust TrueType `cmap`/`loca`/`glyf`
//!    quadratic-Bezier contour parser, zero Python/fontTools runtime dependency.
//! 2. Lucide icons (`lucide-react`, `lucide-react-native`, `lucide-angular`, `lucide-static`)
//!    directly from their ESM icon definitions or `.svg` files.
//!
//! Only falls back to built-in geometric vector paths when `repo_path` is absent or the icon is
//! not found in any installed pack.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

const VECTOR_ICON_ROOTS: &[&str] = &[
    "node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons",
    "node_modules/react-native-vector-icons",
];

const DEFAULT_TTF_PACKS: &[&str] = &[
    "Ionicons",
    "MaterialIcons",
    "MaterialCommunityIcons",
    "Feather",
    "FontAwesome",
    "AntDesign",
    "Entypo",
    "Octicons",
];

const LUCIDE_ICON_DIRS: &[&str] = &[
    "node_modules/lucide-react/dist/esm/icons",
    "node_modules/lucide-react-native/dist/esm/icons",
    "node_modules/lucide-static/icons",
    "node_modules/lucide-angular/esm2020/icons",
    "node_modules/lucide-angular/fesm2022",
];

pub struct ExtractedIconSprite {
    pub sprite_svg: String,
    pub extracted_from_repo: Vec<String>,
    pub fallback_icons: Vec<String>,
}

/// Detect which vector icon packs exist in `<repo>/node_modules`.
pub fn detect_repo_icon_packs(repo_root: &Path) -> Vec<String> {
    let mut packs = Vec::new();
    for root_rel in VECTOR_ICON_ROOTS {
        let base = repo_root.join(root_rel);
        let fonts_dir = base.join("Fonts");
        let glyphs_dir = base.join("glyphmaps");
        if let Ok(entries) = fs::read_dir(&fonts_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("ttf")
                    && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
                    && glyphs_dir.join(format!("{stem}.json")).is_file()
                {
                    let label = format!("ttf:{stem}");
                    if !packs.contains(&label) {
                        packs.push(label);
                    }
                }
            }
        }
    }
    for dir_rel in LUCIDE_ICON_DIRS {
        if repo_root.join(dir_rel).is_dir() {
            let pkg = dir_rel
                .strip_prefix("node_modules/")
                .and_then(|s| s.split('/').next())
                .unwrap_or("lucide");
            let label = format!("lucide:{pkg}");
            if !packs.contains(&label) {
                packs.push(label);
            }
        }
    }
    packs.sort();
    packs
}

/// Extract an inline `<svg>` `<symbol>` sprite for `icons`, preferring exact production glyphs
/// from `repo_root/node_modules` and falling back to `fallback_path_fn` only when unavailable.
pub fn build_repo_aware_svg_sprite(
    icons: &[String],
    template_html: &str,
    repo_root: Option<&Path>,
    fallback_path_fn: fn(&str) -> &'static str,
) -> ExtractedIconSprite {
    let missing: Vec<&String> = icons
        .iter()
        .filter(|icon| {
            let sym_id = symbol_id_for(icon);
            let dq = format!("id=\"ic-{sym_id}\"");
            let sq = format!("id='ic-{sym_id}'");
            !template_html.contains(&dq) && !template_html.contains(&sq)
        })
        .collect();

    if missing.is_empty() {
        return ExtractedIconSprite {
            sprite_svg: String::new(),
            extracted_from_repo: Vec::new(),
            fallback_icons: Vec::new(),
        };
    }

    let mut ttf_cache: HashMap<String, Option<LoadedTtfPack>> = HashMap::new();
    let mut symbols = Vec::with_capacity(missing.len());
    let mut extracted_from_repo = Vec::new();
    let mut fallback_icons = Vec::new();

    for raw_icon in missing {
        let sym_id = symbol_id_for(raw_icon);
        let safe_id = escape_attr(&sym_id);

        if let Some(root) = repo_root
            && let Some(symbol_xml) =
                extract_single_icon_from_repo(root, raw_icon, &safe_id, &mut ttf_cache)
        {
            symbols.push(symbol_xml);
            extracted_from_repo.push(raw_icon.clone());
            continue;
        }

        let path = fallback_path_fn(&sym_id);
        symbols.push(format!(
            "<symbol id=\"ic-{safe_id}\" viewBox=\"0 0 24 24\"><path fill=\"currentColor\" d=\"{path}\"/></symbol>"
        ));
        fallback_icons.push(raw_icon.clone());
    }

    let mut sprite_svg = String::from(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" style=\"position:absolute;width:0;height:0;overflow:hidden\" aria-hidden=\"true\">",
    );
    for sym in symbols {
        sprite_svg.push_str(&sym);
    }
    sprite_svg.push_str("</svg>");

    ExtractedIconSprite {
        sprite_svg,
        extracted_from_repo,
        fallback_icons,
    }
}

/// Normalize `"Pack:icon-name"` or `"icon-name"` into a safe DOM symbol id suffix.
pub fn symbol_id_for(raw_name: &str) -> String {
    let base = raw_name
        .split_once(':')
        .map_or(raw_name, |(_, name)| name)
        .trim();
    base.to_owned()
}

fn escape_attr(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn extract_single_icon_from_repo(
    repo_root: &Path,
    raw_icon: &str,
    safe_id: &str,
    ttf_cache: &mut HashMap<String, Option<LoadedTtfPack>>,
) -> Option<String> {
    if let Some((pack, name)) = raw_icon.split_once(':') {
        let pack_trimmed = pack.trim();
        let name_trimmed = name.trim();
        if pack_trimmed.eq_ignore_ascii_case("lucide") {
            return extract_lucide_symbol(repo_root, name_trimmed, safe_id);
        }
        return extract_ttf_symbol(repo_root, pack_trimmed, name_trimmed, safe_id, ttf_cache);
    }

    let name = raw_icon.trim();
    for pack in DEFAULT_TTF_PACKS {
        if let Some(sym) = extract_ttf_symbol(repo_root, pack, name, safe_id, ttf_cache) {
            return Some(sym);
        }
    }
    extract_lucide_symbol(repo_root, name, safe_id)
}

fn to_kebab_case(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    let mut prev_is_lower = false;
    for (idx, ch) in name.chars().enumerate() {
        if ch.is_ascii_uppercase() {
            if idx > 0 && !out.ends_with('-') {
                out.push('-');
            }
            out.push(ch.to_ascii_lowercase());
            prev_is_lower = true;
        } else if ch.is_ascii_digit() {
            if prev_is_lower && !out.ends_with('-') {
                out.push('-');
            }
            out.push(ch);
            prev_is_lower = false;
        } else if ch == '_' || ch == ' ' {
            out.push('-');
            prev_is_lower = false;
        } else {
            out.push(ch);
            prev_is_lower = ch.is_ascii_lowercase();
        }
    }
    out
}

fn extract_lucide_symbol(repo_root: &Path, name: &str, safe_id: &str) -> Option<String> {
    let kebab = to_kebab_case(name);
    for dir_rel in LUCIDE_ICON_DIRS {
        let base = repo_root.join(dir_rel);
        if !base.is_dir() {
            continue;
        }
        // Static .svg files (lucide-static)
        let svg_file = base.join(format!("{kebab}.svg"));
        if svg_file.is_file()
            && let Ok(raw) = fs::read_to_string(&svg_file)
            && let Some(inner) = extract_svg_inner_markup(&raw)
        {
            return Some(format!(
                "<symbol id=\"ic-{safe_id}\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\">{inner}</symbol>"
            ));
        }

        // ESM icon definition files (lucide-react / lucide-react-native `.js`, lucide-angular `.mjs`)
        for ext in ["js", "mjs"] {
            let js_file = base.join(format!("{kebab}.{ext}"));
            if js_file.is_file()
                && let Ok(src) = fs::read_to_string(&js_file)
                && let Some(inner) = parse_lucide_esm_elements(&src)
            {
                return Some(format!(
                    "<symbol id=\"ic-{safe_id}\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\">{inner}</symbol>"
                ));
            }
        }
    }
    None
}

fn extract_svg_inner_markup(svg: &str) -> Option<String> {
    let open = svg.find("<svg")?;
    let after_open = &svg[open..];
    let gt = after_open.find('>')?;
    let body_start = open + gt + 1;
    let close = svg.rfind("</svg>")?;
    if close <= body_start {
        return None;
    }
    let inner = svg[body_start..close].trim();
    if inner.is_empty() {
        return None;
    }
    Some(inner.to_owned())
}

/// Parse Lucide ESM icon tuples (`createLucideIcon("Name", [...])` or `const Name = [...]`) into SVG elements.
fn parse_lucide_esm_elements(src: &str) -> Option<String> {
    let slice = if let Some(start_arr) = src.find("createLucideIcon(") {
        &src[start_arr..]
    } else if let Some(eq_arr) = src.find("= [") {
        &src[eq_arr..]
    } else {
        let eq_arr = src.find("=[")?;
        &src[eq_arr..]
    };
    let list_open = slice.find('[')?;
    let body = &slice[list_open..];

    let mut elements = String::new();
    let allowed_tags = [
        "path", "circle", "rect", "line", "polyline", "polygon", "ellipse",
    ];
    let mut cursor = 0usize;
    while cursor < body.len() {
        let rest = &body[cursor..];
        let Some(bracket) = rest.find('[') else {
            break;
        };
        let after_bracket = &rest[bracket + 1..];
        let trimmed = after_bracket.trim_start();
        let quote = trimmed.as_bytes().first().copied();
        if quote != Some(b'"') && quote != Some(b'\'') {
            cursor += bracket + 1;
            continue;
        }
        let q = char::from(quote.unwrap_or(b'"'));
        let after_q = &trimmed[1..];
        let Some(end_q) = after_q.find(q) else {
            break;
        };
        let tag = &after_q[..end_q];
        if !allowed_tags.contains(&tag) {
            cursor += bracket + 1;
            continue;
        }
        let after_tag = &after_q[end_q + 1..];
        let Some(obj_open) = after_tag.find('{') else {
            cursor += bracket + 1;
            continue;
        };
        let obj_slice = &after_tag[obj_open + 1..];
        let Some(obj_close) = obj_slice.find('}') else {
            break;
        };
        let props_raw = &obj_slice[..obj_close];
        let attrs = parse_js_object_string_attrs(props_raw);
        if !attrs.is_empty() {
            elements.push('<');
            elements.push_str(tag);
            for (k, v) in attrs {
                if k == "key" {
                    continue;
                }
                elements.push(' ');
                elements.push_str(&k);
                elements.push_str("=\"");
                elements.push_str(&escape_attr(&v));
                elements.push('"');
            }
            elements.push_str("/>");
        }
        // Advance past this object
        let consumed =
            (props_raw.as_ptr() as usize).saturating_sub(body.as_ptr() as usize) + obj_close + 1;
        cursor = consumed.max(cursor + 1);
    }

    if elements.is_empty() {
        None
    } else {
        Some(elements)
    }
}

fn parse_js_object_string_attrs(props_raw: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = props_raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len()
            && (bytes[i].is_ascii_whitespace() || bytes[i] == b',' || bytes[i] == b'\n')
        {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        // Read key (possibly quoted)
        let key_start;
        let key_end;
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            i += 1;
            key_start = i;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            key_end = i;
            if i < bytes.len() {
                i += 1;
            }
        } else {
            key_start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'-')
            {
                i += 1;
            }
            key_end = i;
        }
        let key = props_raw.get(key_start..key_end).unwrap_or("").trim();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            i += 1;
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let val = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            i += 1;
            let mut s = String::new();
            while i < bytes.len() && bytes[i] != q {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 1;
                }
                s.push(char::from(bytes[i]));
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            s
        } else {
            let v_start = i;
            while i < bytes.len() && bytes[i] != b',' && !bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            props_raw.get(v_start..i).unwrap_or("").to_owned()
        };
        if !key.is_empty() && !val.is_empty() {
            let attr_name = match key {
                "strokeWidth" => "stroke-width".to_owned(),
                "strokeLinecap" => "stroke-linecap".to_owned(),
                "strokeLinejoin" => "stroke-linejoin".to_owned(),
                "fillRule" => "fill-rule".to_owned(),
                "clipRule" => "clip-rule".to_owned(),
                other => other.to_owned(),
            };
            out.push((attr_name, val));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Pure-Rust TrueType (.ttf) + Glyphmap Vector Outline Extractor
// ---------------------------------------------------------------------------

struct LoadedTtfPack {
    glyphmap: HashMap<String, u32>,
    font: TtfFont,
}

fn find_ttf_pack_files(repo_root: &Path, pack: &str) -> Option<(PathBuf, PathBuf)> {
    for rel in VECTOR_ICON_ROOTS {
        let base = repo_root.join(rel);
        let font_path = base.join("Fonts").join(format!("{pack}.ttf"));
        let glyph_path = base.join("glyphmaps").join(format!("{pack}.json"));
        if font_path.is_file() && glyph_path.is_file() {
            return Some((font_path, glyph_path));
        }
    }
    None
}

fn extract_ttf_symbol(
    repo_root: &Path,
    pack: &str,
    name: &str,
    safe_id: &str,
    cache: &mut HashMap<String, Option<LoadedTtfPack>>,
) -> Option<String> {
    if !cache.contains_key(pack) {
        let loaded = find_ttf_pack_files(repo_root, pack).and_then(|(font_path, glyph_path)| {
            let glyph_text = fs::read_to_string(&glyph_path).ok()?;
            let glyphmap: HashMap<String, u32> = serde_json::from_str(&glyph_text).ok()?;
            let font_bytes = fs::read(&font_path).ok()?;
            let font = TtfFont::parse(font_bytes)?;
            Some(LoadedTtfPack { glyphmap, font })
        });
        cache.insert(pack.to_owned(), loaded);
    }

    let loaded = cache.get(pack)?.as_ref()?;
    let codepoint = *loaded.glyphmap.get(name)?;
    let glyph_id = loaded.font.glyph_id_for_codepoint(codepoint)?;
    let path_d = loaded.font.glyph_svg_path(glyph_id, 0)?;
    if path_d.is_empty() {
        return None;
    }
    let advance_w = loaded.font.advance_width(glyph_id);
    let upm = i32::from(loaded.font.units_per_em).max(1);
    let vw = if advance_w > 0 {
        i32::from(advance_w)
    } else {
        upm
    };
    let ascent = i32::from(loaded.font.ascent);

    Some(format!(
        "<symbol id=\"ic-{safe_id}\" viewBox=\"0 0 {vw} {upm}\"><g transform=\"translate(0,{ascent}) scale(1,-1)\"><path d=\"{path_d}\" fill=\"currentColor\"/></g></symbol>"
    ))
}

struct TtfFont {
    data: Vec<u8>,
    tables: BTreeMap<[u8; 4], (usize, usize)>,
    units_per_em: u16,
    ascent: i16,
    index_to_loc_format: i16,
    num_glyphs: u16,
    num_h_metrics: u16,
}

impl TtfFont {
    fn parse(data: Vec<u8>) -> Option<Self> {
        if data.len() < 12 {
            return None;
        }
        let num_tables = read_u16(&data, 4)? as usize;
        let mut tables = BTreeMap::new();
        for i in 0..num_tables {
            let rec = 12 + i * 16;
            if rec + 16 > data.len() {
                break;
            }
            let tag = [data[rec], data[rec + 1], data[rec + 2], data[rec + 3]];
            let offset = read_u32(&data, rec + 8)? as usize;
            let length = read_u32(&data, rec + 12)? as usize;
            if offset.checked_add(length)? <= data.len() {
                tables.insert(tag, (offset, length));
            }
        }

        let (head_off, head_len) = *tables.get(b"head")?;
        if head_len < 54 {
            return None;
        }
        let units_per_em = read_u16(&data, head_off + 18)?;
        let index_to_loc_format = read_i16(&data, head_off + 50)?;

        let (hhea_off, hhea_len) = *tables.get(b"hhea")?;
        if hhea_len < 36 {
            return None;
        }
        let ascent = read_i16(&data, hhea_off + 4)?;
        let num_h_metrics = read_u16(&data, hhea_off + 34)?;

        let (maxp_off, maxp_len) = *tables.get(b"maxp")?;
        if maxp_len < 6 {
            return None;
        }
        let num_glyphs = read_u16(&data, maxp_off + 4)?;

        // Must have cmap, loca, glyf for TrueType outlines.
        if !tables.contains_key(b"cmap")
            || !tables.contains_key(b"loca")
            || !tables.contains_key(b"glyf")
        {
            return None;
        }

        Some(Self {
            data,
            tables,
            units_per_em,
            ascent,
            index_to_loc_format,
            num_glyphs,
            num_h_metrics,
        })
    }

    fn table_slice(&self, tag: &[u8; 4]) -> Option<&[u8]> {
        let (off, len) = *self.tables.get(tag)?;
        self.data.get(off..off + len)
    }

    fn advance_width(&self, glyph_id: u16) -> u16 {
        let Some(hmtx) = self.table_slice(b"hmtx") else {
            return self.units_per_em;
        };
        if self.num_h_metrics == 0 {
            return self.units_per_em;
        }
        let idx = if glyph_id < self.num_h_metrics {
            usize::from(glyph_id)
        } else {
            usize::from(self.num_h_metrics - 1)
        };
        read_u16(hmtx, idx * 4).unwrap_or(self.units_per_em)
    }

    fn glyph_id_for_codepoint(&self, codepoint: u32) -> Option<u16> {
        let cmap = self.table_slice(b"cmap")?;
        let num_records = read_u16(cmap, 2)? as usize;

        let mut best_format12: Option<usize> = None;
        let mut best_format4: Option<usize> = None;

        for i in 0..num_records {
            let rec = 4 + i * 8;
            let platform_id = read_u16(cmap, rec)?;
            let encoding_id = read_u16(cmap, rec + 2)?;
            let sub_off = read_u32(cmap, rec + 4)? as usize;
            let format = read_u16(cmap, sub_off)?;
            let is_unicode =
                platform_id == 0 || (platform_id == 3 && (encoding_id == 1 || encoding_id == 10));
            if !is_unicode {
                continue;
            }
            if format == 12 {
                best_format12 = Some(sub_off);
            } else if format == 4 && best_format4.is_none() {
                best_format4 = Some(sub_off);
            }
        }

        if let Some(off) = best_format12
            && let Some(gid) = lookup_cmap_format12(cmap, off, codepoint)
        {
            return Some(gid);
        }
        if let Some(off) = best_format4
            && let Some(gid) = lookup_cmap_format4(cmap, off, codepoint)
        {
            return Some(gid);
        }
        None
    }

    fn glyph_range(&self, glyph_id: u16) -> Option<(usize, usize)> {
        if glyph_id >= self.num_glyphs {
            return None;
        }
        let loca = self.table_slice(b"loca")?;
        let idx = usize::from(glyph_id);
        let (start, end) = if self.index_to_loc_format == 0 {
            let s = usize::from(read_u16(loca, idx * 2)?) * 2;
            let e = usize::from(read_u16(loca, (idx + 1) * 2)?) * 2;
            (s, e)
        } else {
            let s = read_u32(loca, idx * 4)? as usize;
            let e = read_u32(loca, (idx + 1) * 4)? as usize;
            (s, e)
        };
        if end < start {
            return None;
        }
        Some((start, end))
    }

    fn glyph_svg_path(&self, glyph_id: u16, depth: u8) -> Option<String> {
        if depth > 8 {
            return None;
        }
        let (start, end) = self.glyph_range(glyph_id)?;
        if start == end {
            return Some(String::new());
        }
        let glyf = self.table_slice(b"glyf")?;
        let slice = glyf.get(start..end)?;
        let contours = self.extract_glyph_contours(slice, depth)?;
        Some(contours_to_svg_path(&contours))
    }

    fn extract_glyph_contours(
        &self,
        slice: &[u8],
        depth: u8,
    ) -> Option<Vec<Vec<(f64, f64, bool)>>> {
        if slice.len() < 10 {
            return None;
        }
        let num_contours = read_i16(slice, 0)?;
        if num_contours >= 0 {
            parse_simple_glyph_contours(slice, usize::try_from(num_contours).ok()?)
        } else {
            self.parse_compound_glyph_contours(slice, depth)
        }
    }

    fn parse_compound_glyph_contours(
        &self,
        slice: &[u8],
        depth: u8,
    ) -> Option<Vec<Vec<(f64, f64, bool)>>> {
        if depth > 8 {
            return None;
        }
        let mut cursor = 10usize;
        let mut all_contours = Vec::new();
        loop {
            let flags = read_u16(slice, cursor)?;
            let comp_gid = read_u16(slice, cursor + 2)?;
            cursor += 4;

            let (dx, dy) = if (flags & 0x0001) != 0 {
                let x = f64::from(read_i16(slice, cursor)?);
                let y = f64::from(read_i16(slice, cursor + 2)?);
                cursor += 4;
                (x, y)
            } else {
                let x = f64::from(read_i8(slice, cursor)?);
                let y = f64::from(read_i8(slice, cursor + 1)?);
                cursor += 2;
                (x, y)
            };

            let (mut a, mut b, mut c, mut d) = (1.0_f64, 0.0_f64, 0.0_f64, 1.0_f64);
            if (flags & 0x0008) != 0 {
                let s = f64::from(read_i16(slice, cursor)?) / 16384.0;
                cursor += 2;
                a = s;
                d = s;
            } else if (flags & 0x0040) != 0 {
                a = f64::from(read_i16(slice, cursor)?) / 16384.0;
                d = f64::from(read_i16(slice, cursor + 2)?) / 16384.0;
                cursor += 4;
            } else if (flags & 0x0080) != 0 {
                a = f64::from(read_i16(slice, cursor)?) / 16384.0;
                b = f64::from(read_i16(slice, cursor + 2)?) / 16384.0;
                c = f64::from(read_i16(slice, cursor + 4)?) / 16384.0;
                d = f64::from(read_i16(slice, cursor + 6)?) / 16384.0;
                cursor += 8;
            }

            if let Some((start, end)) = self.glyph_range(comp_gid)
                && end > start
                && let Some(glyf) = self.table_slice(b"glyf")
                && let Some(comp_slice) = glyf.get(start..end)
                && let Some(comp_contours) = self.extract_glyph_contours(comp_slice, depth + 1)
            {
                let args_are_xy = (flags & 0x0002) != 0;
                let tx = if args_are_xy { dx } else { 0.0 };
                let ty = if args_are_xy { dy } else { 0.0 };
                for contour in comp_contours {
                    let transformed: Vec<(f64, f64, bool)> = contour
                        .into_iter()
                        .map(|(x, y, on)| (a * x + c * y + tx, b * x + d * y + ty, on))
                        .collect();
                    all_contours.push(transformed);
                }
            }

            if (flags & 0x0020) == 0 {
                break;
            }
        }
        Some(all_contours)
    }
}

fn parse_simple_glyph_contours(
    slice: &[u8],
    num_contours: usize,
) -> Option<Vec<Vec<(f64, f64, bool)>>> {
    if num_contours == 0 {
        return Some(Vec::new());
    }
    let mut end_pts = Vec::with_capacity(num_contours);
    for i in 0..num_contours {
        end_pts.push(usize::from(read_u16(slice, 10 + i * 2)?));
    }
    let num_points = end_pts.last().copied()?.checked_add(1)?;
    let instr_off = 10 + num_contours * 2;
    let instr_len = usize::from(read_u16(slice, instr_off)?);
    let mut cursor = instr_off + 2 + instr_len;
    if cursor > slice.len() {
        return None;
    }

    let mut flags = Vec::with_capacity(num_points);
    while flags.len() < num_points {
        let flag = *slice.get(cursor)?;
        cursor += 1;
        flags.push(flag);
        if (flag & 0x08) != 0 {
            let repeat = usize::from(*slice.get(cursor)?);
            cursor += 1;
            for _ in 0..repeat {
                if flags.len() >= num_points {
                    break;
                }
                flags.push(flag);
            }
        }
    }

    let mut xs = Vec::with_capacity(num_points);
    let mut x = 0_i32;
    for &flag in &flags {
        let short = (flag & 0x02) != 0;
        let same_or_pos = (flag & 0x10) != 0;
        if short {
            let delta = i32::from(*slice.get(cursor)?);
            cursor += 1;
            x += if same_or_pos { delta } else { -delta };
        } else if !same_or_pos {
            let delta = i32::from(read_i16(slice, cursor)?);
            cursor += 2;
            x += delta;
        }
        xs.push(f64::from(x));
    }

    let mut ys = Vec::with_capacity(num_points);
    let mut y = 0_i32;
    for &flag in &flags {
        let short = (flag & 0x04) != 0;
        let same_or_pos = (flag & 0x20) != 0;
        if short {
            let delta = i32::from(*slice.get(cursor)?);
            cursor += 1;
            y += if same_or_pos { delta } else { -delta };
        } else if !same_or_pos {
            let delta = i32::from(read_i16(slice, cursor)?);
            cursor += 2;
            y += delta;
        }
        ys.push(f64::from(y));
    }

    let mut contours = Vec::with_capacity(num_contours);
    let mut start = 0usize;
    for end in end_pts {
        if end < start || end >= num_points {
            return None;
        }
        let mut pts = Vec::with_capacity(end - start + 1);
        for idx in start..=end {
            pts.push((xs[idx], ys[idx], (flags[idx] & 0x01) != 0));
        }
        contours.push(pts);
        start = end + 1;
    }
    Some(contours)
}

fn fmt_num(v: f64) -> String {
    let rounded = (v * 10.0).round() / 10.0;
    if (rounded - rounded.trunc()).abs() < 1e-6 {
        format!("{}", rounded as i64)
    } else {
        format!("{rounded:.1}")
    }
}

fn contours_to_svg_path(contours: &[Vec<(f64, f64, bool)>]) -> String {
    let mut d = String::new();
    for pts in contours {
        let n = pts.len();
        if n == 0 {
            continue;
        }
        // Find starting on-curve point (or synthetic midpoint between last and first off-curve).
        let (start_pt, first_idx) = if pts[0].2 {
            ((pts[0].0, pts[0].1), 1usize)
        } else if pts[n - 1].2 {
            ((pts[n - 1].0, pts[n - 1].1), 0usize)
        } else {
            (
                (
                    (pts[n - 1].0 + pts[0].0) * 0.5,
                    (pts[n - 1].1 + pts[0].1) * 0.5,
                ),
                0usize,
            )
        };

        if !d.is_empty() {
            d.push(' ');
        }
        d.push('M');
        d.push_str(&fmt_num(start_pt.0));
        d.push(' ');
        d.push_str(&fmt_num(start_pt.1));

        let mut i = first_idx;
        while i < n {
            let (x, y, on) = pts[i];
            if on {
                d.push('L');
                d.push_str(&fmt_num(x));
                d.push(' ');
                d.push_str(&fmt_num(y));
                i += 1;
            } else {
                // Quadratic Bezier control point
                let next_idx = (i + 1) % n;
                let (nx, ny, next_on) = pts[next_idx];
                if next_on {
                    d.push('Q');
                    d.push_str(&fmt_num(x));
                    d.push(' ');
                    d.push_str(&fmt_num(y));
                    d.push(' ');
                    d.push_str(&fmt_num(nx));
                    d.push(' ');
                    d.push_str(&fmt_num(ny));
                    i += 2;
                } else {
                    let mx = (x + nx) * 0.5;
                    let my = (y + ny) * 0.5;
                    d.push('Q');
                    d.push_str(&fmt_num(x));
                    d.push(' ');
                    d.push_str(&fmt_num(y));
                    d.push(' ');
                    d.push_str(&fmt_num(mx));
                    d.push(' ');
                    d.push_str(&fmt_num(my));
                    i += 1;
                }
            }
        }
        d.push('Z');
    }
    d
}

fn lookup_cmap_format4(cmap: &[u8], off: usize, codepoint: u32) -> Option<u16> {
    let cp = u16::try_from(codepoint).ok()?;
    let seg_count_x2 = usize::from(read_u16(cmap, off + 6)?);
    let seg_count = seg_count_x2 / 2;
    let end_codes_off = off + 14;
    let start_codes_off = end_codes_off + seg_count_x2 + 2;
    let id_delta_off = start_codes_off + seg_count_x2;
    let id_range_off = id_delta_off + seg_count_x2;

    for i in 0..seg_count {
        let end_code = read_u16(cmap, end_codes_off + i * 2)?;
        if cp > end_code {
            continue;
        }
        let start_code = read_u16(cmap, start_codes_off + i * 2)?;
        if cp < start_code {
            return None;
        }
        let id_delta = read_i16(cmap, id_delta_off + i * 2)?;
        let range_offset = usize::from(read_u16(cmap, id_range_off + i * 2)?);
        let gid = if range_offset == 0 {
            u16::try_from((i32::from(cp) + i32::from(id_delta)).rem_euclid(65536)).ok()?
        } else {
            let glyph_idx_off =
                id_range_off + i * 2 + range_offset + usize::from(cp - start_code) * 2;
            let raw_gid = read_u16(cmap, glyph_idx_off)?;
            if raw_gid == 0 {
                0
            } else {
                u16::try_from((i32::from(raw_gid) + i32::from(id_delta)).rem_euclid(65536)).ok()?
            }
        };
        return if gid == 0 { None } else { Some(gid) };
    }
    None
}

fn lookup_cmap_format12(cmap: &[u8], off: usize, codepoint: u32) -> Option<u16> {
    let num_groups = read_u32(cmap, off + 12)? as usize;
    let mut lo = 0usize;
    let mut hi = num_groups;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let rec = off + 16 + mid * 12;
        let start_char = read_u32(cmap, rec)?;
        let end_char = read_u32(cmap, rec + 4)?;
        if codepoint < start_char {
            hi = mid;
        } else if codepoint > end_char {
            lo = mid + 1;
        } else {
            let start_gid = read_u32(cmap, rec + 8)?;
            let gid = start_gid.checked_add(codepoint - start_char)?;
            return u16::try_from(gid).ok().filter(|&g| g != 0);
        }
    }
    None
}

fn read_u16(data: &[u8], off: usize) -> Option<u16> {
    let bytes = data.get(off..off + 2)?;
    Some(u16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_i16(data: &[u8], off: usize) -> Option<i16> {
    let bytes = data.get(off..off + 2)?;
    Some(i16::from_be_bytes([bytes[0], bytes[1]]))
}

fn read_i8(data: &[u8], off: usize) -> Option<i8> {
    data.get(off).map(|&b| i8::from_be_bytes([b]))
}

fn read_u32(data: &[u8], off: usize) -> Option<u32> {
    let bytes = data.get(off..off + 4)?;
    Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_fallback(_name: &str) -> &'static str {
        "M0 0h24v24H0z"
    }

    #[test]
    fn parses_lucide_esm_icon_into_clean_svg_symbol() {
        let temp = std::env::temp_dir().join(format!("harpia-lucide-{}", uuid::Uuid::new_v4()));
        let icons_dir = temp.join("node_modules/lucide-react/dist/esm/icons");
        assert!(fs::create_dir_all(&icons_dir).is_ok());
        let src = r#"
import createLucideIcon from '../createLucideIcon.js';
const Package = createLucideIcon("Package", [
  ["path", { d: "M11 21.73a2 2 0 0 0 2 0l7-4", key: "1a0edw" }],
  ["polyline", { points: "3.29 7 12 12 20.71 7", key: "ousv84" }]
]);
export { Package as default };
"#;
        assert!(fs::write(icons_dir.join("package.js"), src).is_ok());

        let result = build_repo_aware_svg_sprite(
            &["Lucide:Package".to_owned(), "unknown-icon".to_owned()],
            "",
            Some(&temp),
            dummy_fallback,
        );
        assert_eq!(
            result.extracted_from_repo,
            vec!["Lucide:Package".to_owned()]
        );
        assert_eq!(result.fallback_icons, vec!["unknown-icon".to_owned()]);
        assert!(result.sprite_svg.contains("id=\"ic-Package\""));
        assert!(result.sprite_svg.contains("M11 21.73a2 2 0 0 0 2 0l7-4"));
        assert!(
            result
                .sprite_svg
                .contains("<polyline points=\"3.29 7 12 12 20.71 7\"/>")
        );
        assert!(!result.sprite_svg.contains("key="));

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn extracts_real_ionicons_ttf_glyphs_when_bidchex_mobile_is_present() {
        let mobile_repo = Path::new("/home/jpster/repos/bidchex-repos/bidchex-mobile");
        if !mobile_repo.join("node_modules/@expo/vector-icons").is_dir() {
            return;
        }
        let packs = detect_repo_icon_packs(mobile_repo);
        assert!(packs.contains(&"ttf:Ionicons".to_owned()));
        assert!(packs.contains(&"lucide:lucide-react-native".to_owned()));

        let icons = vec![
            "cube-outline".to_owned(),
            "home-outline".to_owned(),
            "calendar-outline".to_owned(),
            "image-outline".to_owned(),
            "business-outline".to_owned(),
            "Lucide:Package".to_owned(),
        ];
        let result = build_repo_aware_svg_sprite(&icons, "", Some(mobile_repo), dummy_fallback);
        assert_eq!(
            result.fallback_icons.len(),
            0,
            "all real icons must extract from node_modules"
        );
        assert_eq!(result.extracted_from_repo.len(), icons.len());
        assert!(result.sprite_svg.contains("id=\"ic-cube-outline\""));
        assert!(result.sprite_svg.contains("scale(1,-1)"));
        assert!(result.sprite_svg.contains("id=\"ic-Package\""));
    }
}
