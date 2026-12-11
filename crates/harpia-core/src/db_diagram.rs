//! Native Harpia Database Diagrams & Before/After Schema Diff Engine:
//! - Multi-format pure-Rust schema introspector (SQL DDL, TypeORM entities, Prisma, Drizzle, JSON)
//! - Git-ref introspection so Before vs After comparisons work cleanly against any branch/commit
//! - Deterministic schema diffing with migration risk analysis & SQL DDL preview
//! - Interactive, self-contained HTML ERD & Before/After canvas with pan/zoom, draggable tables,
//!   SVG FK relations, Diff/Before/After/Split modes, and Harpia Collab spatial table/column bridge

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use harpia_protocol::{
    DbChangeKind, DbColumnDiff, DbColumnSpec, DbDiagramRenderParams, DbDiagramResult,
    DbForeignKeySpec, DbIndexSpec, DbIntrospectParams, DbMigrationRisk, DbRiskSeverity,
    DbSchemaDiff, DbSchemaSpec, DbSourceFormat, DbTableDiff, DbTableSpec,
};
use ignore::WalkBuilder;

const DEFAULT_MAX_SCHEMA_FILES: usize = 250;
const MAX_SCHEMA_FILE_BYTES: u64 = 1_500_000;

fn is_candidate_schema_file(rel: &str, format: DbSourceFormat) -> bool {
    let lower = rel.to_ascii_lowercase();
    if lower.contains("node_modules/")
        || lower.contains("/dist/")
        || lower.contains("/build/")
        || lower.contains("/target/")
        || lower.contains(".spec.")
        || lower.contains(".test.")
    {
        return false;
    }
    match format {
        DbSourceFormat::Sql => lower.ends_with(".sql"),
        DbSourceFormat::Prisma => lower.ends_with(".prisma"),
        DbSourceFormat::Typeorm => lower.ends_with(".entity.ts"),
        DbSourceFormat::Drizzle => {
            lower.ends_with(".ts")
                && (lower.contains("schema")
                    || lower.contains("drizzle")
                    || lower.contains("tables"))
        }
        DbSourceFormat::Json => lower.ends_with(".db.json") || lower.ends_with("schema.json"),
        DbSourceFormat::Auto => {
            lower.ends_with(".prisma")
                || lower.ends_with(".entity.ts")
                || lower.ends_with(".sql")
                || (lower.ends_with(".ts")
                    && (lower.contains("schema") || lower.contains("drizzle")))
        }
    }
}

fn read_schema_files_from_fs(
    root: &Path,
    format: DbSourceFormat,
    max_files: usize,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    if root.is_file() {
        if let Ok(content) = fs::read_to_string(root) {
            let name = root
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "schema".to_owned());
            out.push((name, content));
        }
        return out;
    }

    let walker = WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                "node_modules" | "target" | "dist" | "build" | ".next" | ".git"
            )
        })
        .build();

    for entry in walker.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let rel = path
            .strip_prefix(root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");
        if !is_candidate_schema_file(&rel, format) {
            continue;
        }
        let Ok(meta) = fs::metadata(path) else {
            continue;
        };
        if meta.len() > MAX_SCHEMA_FILE_BYTES {
            continue;
        }
        if let Ok(content) = fs::read_to_string(path) {
            out.push((rel, content));
            if out.len() >= max_files {
                break;
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn read_schema_files_from_git(
    repo_dir: &Path,
    git_ref: &str,
    format: DbSourceFormat,
    max_files: usize,
) -> Result<Vec<(String, String)>, String> {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::process::Stdio;

    let ls = Command::new("git")
        .args(["ls-tree", "-r", "--name-only", git_ref])
        .current_dir(repo_dir)
        .output()
        .map_err(|e| format!("failed to run git ls-tree: {e}"))?;
    if !ls.status.success() {
        let err = String::from_utf8_lossy(&ls.stderr);
        return Err(format!(
            "git ls-tree failed for ref '{git_ref}': {}",
            err.trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&ls.stdout);
    let candidates: Vec<String> = stdout
        .lines()
        .map(str::trim)
        .filter(|rel| is_candidate_schema_file(rel, format))
        .take(max_files)
        .map(str::to_owned)
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    // Stream all candidate blobs in a single `git cat-file --batch` subprocess
    // instead of spawning N sequential `git show` processes (50x-130x faster).
    let mut child = Command::new("git")
        .args(["cat-file", "--batch"])
        .current_dir(repo_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to spawn git cat-file --batch: {e}"))?;

    let child_stdin = child.stdin.take();
    let child_stdout = child.stdout.take();

    let mut out = Vec::with_capacity(candidates.len());
    std::thread::scope(|s| {
        let writer_handle = s.spawn(|| {
            if let Some(mut stdin) = child_stdin {
                for rel in &candidates {
                    let _ = writeln!(stdin, "{git_ref}:{rel}");
                }
                let _ = stdin.flush();
            }
        });

        if let Some(stdout_pipe) = child_stdout {
            let mut reader = BufReader::with_capacity(64 * 1024, stdout_pipe);
            let mut header = String::new();
            for rel in &candidates {
                header.clear();
                let Ok(read_len) = reader.read_line(&mut header) else {
                    break;
                };
                if read_len == 0 {
                    break;
                }
                let trimmed = header.trim_end_matches(['\r', '\n']);
                if trimmed.ends_with(" missing") {
                    continue;
                }
                let mut parts = trimmed.split_whitespace();
                let _oid = parts.next();
                let obj_type = parts.next().unwrap_or("");
                let Some(size) = parts.next().and_then(|s| s.parse::<u64>().ok()) else {
                    break;
                };
                if obj_type == "blob" && size <= MAX_SCHEMA_FILE_BYTES {
                    let cap = usize::try_from(size).unwrap_or(0);
                    let mut buf = vec![0u8; cap];
                    if reader.read_exact(&mut buf).is_err() {
                        break;
                    }
                    let mut nl = [0u8; 1];
                    let _ = reader.read_exact(&mut nl);
                    if let Ok(text) = String::from_utf8(buf) {
                        out.push((rel.clone(), text));
                    }
                } else {
                    // Drain oversized or non-blob payload + trailing newline cleanly.
                    if std::io::copy(&mut reader.by_ref().take(size + 1), &mut std::io::sink())
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }

        let _ = writer_handle.join();
    });
    let _ = child.wait();
    Ok(out)
}

fn clean_ident(raw: &str) -> String {
    raw.trim()
        .trim_matches('"')
        .trim_matches('`')
        .trim_matches('\'')
        .trim_matches('[')
        .trim_matches(']')
        .to_owned()
}

fn split_top_level_commas(body: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut depth: i32 = 0;
    let mut in_single = false;
    let mut in_double = false;
    for ch in body.chars() {
        match ch {
            '\'' if !in_double => {
                in_single = !in_single;
                cur.push(ch);
            }
            '"' if !in_single => {
                in_double = !in_double;
                cur.push(ch);
            }
            '(' | '{' | '[' if !in_single && !in_double => {
                depth += 1;
                cur.push(ch);
            }
            ')' | '}' | ']' if !in_single && !in_double => {
                depth = (depth - 1).max(0);
                cur.push(ch);
            }
            ',' if depth == 0 && !in_single && !in_double => {
                let t = cur.trim();
                if !t.is_empty() {
                    parts.push(t.to_owned());
                }
                cur.clear();
            }
            _ => cur.push(ch),
        }
    }
    let t = cur.trim();
    if !t.is_empty() {
        parts.push(t.to_owned());
    }
    parts
}

fn extract_balanced_block(text: &str, open: char, close: char) -> Option<(String, usize)> {
    let start = text.find(open)?;
    let mut depth: i32 = 0;
    let mut in_single = false;
    let mut in_double = false;
    for (offset, ch) in text[start..].char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            c if c == open && !in_single && !in_double => depth += 1,
            c if c == close && !in_single && !in_double => {
                depth -= 1;
                if depth == 0 {
                    let inner = &text[start + open.len_utf8()..start + offset];
                    return Some((inner.to_owned(), start + offset + close.len_utf8()));
                }
            }
            _ => {}
        }
    }
    None
}

fn strip_sql_line_comments(content: &str) -> String {
    let mut out = String::with_capacity(content.len());
    for line in content.lines() {
        let cleaned = match line.find("--") {
            Some(pos) => &line[..pos],
            None => line,
        };
        out.push_str(cleaned);
        out.push('\n');
    }
    out
}

#[allow(clippy::too_many_lines)]
fn parse_sql_content(rel: &str, content: &str, tables: &mut BTreeMap<String, DbTableSpec>) {
    let cleaned = strip_sql_line_comments(content);
    let lower = cleaned.to_ascii_lowercase();
    let mut cursor = 0usize;

    while let Some(rel_pos) = lower[cursor..].find("create table") {
        let start = cursor + rel_pos;
        let after = &cleaned[start + "create table".len()..];
        let after_trimmed = after.trim_start();
        let after_exists = if after_trimmed
            .to_ascii_lowercase()
            .starts_with("if not exists")
        {
            after_trimmed["if not exists".len()..].trim_start()
        } else {
            after_trimmed
        };

        let Some(open_idx) = after_exists.find('(') else {
            cursor = start + 12;
            continue;
        };
        let raw_table_name = after_exists[..open_idx].trim();
        let (schema_opt, table_name) = if let Some((sc, tb)) = raw_table_name.split_once('.') {
            (Some(clean_ident(sc)), clean_ident(tb))
        } else {
            (None, clean_ident(raw_table_name))
        };

        let Some((body, consumed)) = extract_balanced_block(&after_exists[open_idx..], '(', ')')
        else {
            cursor = start + 12;
            continue;
        };

        let table_entry = tables
            .entry(table_name.clone())
            .or_insert_with(|| DbTableSpec {
                name: table_name.clone(),
                schema: schema_opt,
                source_file: Some(rel.to_owned()),
                description: None,
                columns: Vec::new(),
                foreign_keys: Vec::new(),
                indexes: Vec::new(),
            });

        let mut composite_pks: BTreeSet<String> = BTreeSet::new();

        for item in split_top_level_commas(&body) {
            let item_clean = item.trim();
            if item_clean.is_empty() {
                continue;
            }
            let item_lower = item_clean.to_ascii_lowercase();

            if item_lower.starts_with("primary key") {
                if let Some((pk_body, _)) = extract_balanced_block(item_clean, '(', ')') {
                    for col in pk_body.split(',') {
                        composite_pks.insert(clean_ident(col));
                    }
                }
                continue;
            }

            if item_lower.starts_with("constraint ") || item_lower.starts_with("foreign key") {
                if let Some(fk) = parse_sql_table_fk(item_clean) {
                    table_entry.foreign_keys.push(fk);
                } else if item_lower.contains("primary key")
                    && let Some(pk_pos) = item_lower.find("primary key")
                    && let Some((pk_body, _)) =
                        extract_balanced_block(&item_clean[pk_pos..], '(', ')')
                {
                    for col in pk_body.split(',') {
                        composite_pks.insert(clean_ident(col));
                    }
                }
                continue;
            }

            if item_lower.starts_with("unique ") || item_lower.starts_with("check ") {
                continue;
            }

            let tokens: Vec<&str> = item_clean.split_whitespace().collect();
            if tokens.len() < 2 {
                continue;
            }
            let col_name = clean_ident(tokens[0]);
            if col_name.is_empty() {
                continue;
            }
            let data_type = extract_sql_column_type(tokens[1..].join(" ").as_str());
            let primary_key = item_lower.contains("primary key");
            let not_null = item_lower.contains("not null") || primary_key;
            let unique = item_lower.contains(" unique") || item_lower.ends_with("unique");
            let default_value = extract_sql_default(item_clean);
            let mut references = None;

            if let Some(ref_pos) = item_lower.find("references ") {
                let ref_tail = item_clean[ref_pos + "references ".len()..].trim();
                if let Some((to_table, to_col, on_delete)) = parse_sql_references_clause(ref_tail) {
                    references = Some(format!("{to_table}.{to_col}"));
                    table_entry.foreign_keys.push(DbForeignKeySpec {
                        name: None,
                        from_column: col_name.clone(),
                        to_table,
                        to_column: to_col,
                        on_delete,
                        cardinality: if unique {
                            "1:1".to_owned()
                        } else {
                            "1:N".to_owned()
                        },
                    });
                }
            }

            if !table_entry.columns.iter().any(|c| c.name == col_name) {
                table_entry.columns.push(DbColumnSpec {
                    name: col_name,
                    data_type,
                    nullable: !not_null,
                    primary_key,
                    unique,
                    default_value,
                    references,
                    comment: None,
                });
            }
        }

        for col in &mut table_entry.columns {
            if composite_pks.contains(&col.name) {
                col.primary_key = true;
                col.nullable = false;
            }
        }

        let advanced =
            (after_exists.as_ptr() as usize - cleaned.as_ptr() as usize) + open_idx + consumed;
        cursor = advanced.max(start + 12);
    }

    // Parse CREATE [UNIQUE] INDEX statements
    let mut idx_cursor = 0usize;
    while let Some(pos) = lower[idx_cursor..].find("index ") {
        let abs = idx_cursor + pos;
        let line_start = cleaned[..abs].rfind('\n').map_or(0, |i| i + 1);
        let prefix = lower[line_start..abs].trim();
        if prefix.starts_with("create") {
            let unique = prefix.contains("unique");
            let rest = cleaned[abs + 6..].trim_start();
            let rest = if rest.to_ascii_lowercase().starts_with("if not exists") {
                rest["if not exists".len()..].trim_start()
            } else {
                rest
            };
            let rest_lower = rest.to_ascii_lowercase();
            if let Some(on_pos) = rest_lower.find(" on ") {
                let idx_name = clean_ident(rest[..on_pos].trim());
                let after_on = rest[on_pos + 4..].trim_start();
                if let Some(open) = after_on.find('(')
                    && let Some((cols_raw, _)) = extract_balanced_block(&after_on[open..], '(', ')')
                {
                    let raw_tbl = after_on[..open].trim();
                    let tbl = raw_tbl
                        .split('.')
                        .next_back()
                        .map(clean_ident)
                        .unwrap_or_default();
                    let cols: Vec<String> = cols_raw
                        .split(',')
                        .map(|c| {
                            let first = c.split_whitespace().next().unwrap_or("");
                            clean_ident(first)
                        })
                        .filter(|c| !c.is_empty())
                        .collect();
                    if let Some(table) = tables.get_mut(&tbl)
                        && !cols.is_empty()
                        && !table.indexes.iter().any(|i| i.name == idx_name)
                    {
                        table.indexes.push(DbIndexSpec {
                            name: idx_name,
                            columns: cols,
                            unique,
                        });
                    }
                }
            }
        }
        idx_cursor = abs + 6;
    }
}

fn extract_sql_column_type(tail: &str) -> String {
    let stop_words = [
        "not",
        "null",
        "primary",
        "unique",
        "default",
        "references",
        "check",
        "constraint",
        "generated",
        "collate",
    ];
    let mut parts = Vec::new();
    for tok in tail.split_whitespace() {
        let lower = tok.to_ascii_lowercase();
        if stop_words.contains(&lower.as_str()) {
            break;
        }
        parts.push(tok);
        if parts.len() >= 3 {
            break;
        }
    }
    if parts.is_empty() {
        "text".to_owned()
    } else {
        parts.join(" ")
    }
}

fn extract_sql_default(item: &str) -> Option<String> {
    let lower = item.to_ascii_lowercase();
    let pos = lower.find("default ")?;
    let tail = item[pos + 8..].trim();
    let mut out = String::new();
    let mut depth = 0i32;
    let mut in_quote = false;
    for ch in tail.chars() {
        if ch == '\'' {
            in_quote = !in_quote;
            out.push(ch);
            continue;
        }
        if !in_quote {
            if ch == '(' {
                depth += 1;
            } else if ch == ')' && depth > 0 {
                depth -= 1;
            } else if ch.is_whitespace() && depth == 0 && !out.is_empty() {
                break;
            }
        }
        out.push(ch);
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn parse_sql_references_clause(ref_tail: &str) -> Option<(String, String, Option<String>)> {
    let open = ref_tail.find('(')?;
    let raw_tbl = ref_tail[..open].trim();
    let to_table = raw_tbl
        .split('.')
        .next_back()
        .map(clean_ident)
        .unwrap_or_default();
    let (col_body, end_pos) = extract_balanced_block(&ref_tail[open..], '(', ')')?;
    let to_col = clean_ident(col_body.split(',').next().unwrap_or("id"));
    let rest = &ref_tail[open + end_pos..];
    let rest_lower = rest.to_ascii_lowercase();
    let on_delete = rest_lower.find("on delete ").map(|pos| {
        let words: Vec<&str> = rest[pos + 10..].split_whitespace().collect();
        if words.len() >= 2 && words[0].eq_ignore_ascii_case("set") {
            format!(
                "{} {}",
                words[0].to_ascii_uppercase(),
                words[1].to_ascii_uppercase()
            )
        } else if !words.is_empty() {
            words[0].to_ascii_uppercase()
        } else {
            "NO ACTION".to_owned()
        }
    });
    if to_table.is_empty() || to_col.is_empty() {
        None
    } else {
        Some((to_table, to_col, on_delete))
    }
}

fn parse_sql_table_fk(item: &str) -> Option<DbForeignKeySpec> {
    let lower = item.to_ascii_lowercase();
    let fk_pos = lower.find("foreign key")?;
    let name = if lower.starts_with("constraint ") {
        item["constraint ".len()..fk_pos]
            .split_whitespace()
            .next()
            .map(clean_ident)
    } else {
        None
    };
    let (from_body, after_from) = extract_balanced_block(&item[fk_pos..], '(', ')')?;
    let from_col = clean_ident(from_body.split(',').next().unwrap_or(""));
    let after = &item[fk_pos + after_from..];
    let after_lower = after.to_ascii_lowercase();
    let ref_pos = after_lower.find("references ")?;
    let (to_table, to_column, on_delete) =
        parse_sql_references_clause(after[ref_pos + 11..].trim())?;
    Some(DbForeignKeySpec {
        name,
        from_column: from_col,
        to_table,
        to_column,
        on_delete,
        cardinality: "1:N".to_owned(),
    })
}

fn parse_prisma_content(rel: &str, content: &str, tables: &mut BTreeMap<String, DbTableSpec>) {
    let mut cursor = 0usize;
    while let Some(pos) = content[cursor..].find("model ") {
        let abs = cursor + pos;
        let line_ok = abs == 0
            || content[..abs]
                .chars()
                .next_back()
                .is_some_and(|c| c == '\n' || c == '\r');
        if !line_ok {
            cursor = abs + 6;
            continue;
        }
        let rest = &content[abs + 6..];
        let Some(brace) = rest.find('{') else {
            break;
        };
        let model_name = rest[..brace].trim().to_owned();
        let Some((body, consumed)) = extract_balanced_block(&rest[brace..], '{', '}') else {
            break;
        };

        let mut table_name = model_name.clone();
        let mut columns = Vec::new();
        let mut foreign_keys = Vec::new();
        let mut indexes = Vec::new();

        for raw_line in body.lines() {
            let line = raw_line.split("//").next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            if line.starts_with("@@map(") {
                if let Some((mapped, _)) = extract_balanced_block(line, '(', ')') {
                    let clean = clean_ident(&mapped);
                    if !clean.is_empty() {
                        table_name = clean;
                    }
                }
                continue;
            }
            if line.starts_with("@@index(") || line.starts_with("@@unique(") {
                let unique = line.starts_with("@@unique(");
                if let Some((cols_raw, _)) = extract_balanced_block(line, '[', ']') {
                    let cols: Vec<String> = cols_raw
                        .split(',')
                        .map(clean_ident)
                        .filter(|s| !s.is_empty())
                        .collect();
                    if !cols.is_empty() {
                        indexes.push(DbIndexSpec {
                            name: format!(
                                "idx_{}_{}",
                                table_name.to_ascii_lowercase(),
                                cols.join("_")
                            ),
                            columns: cols,
                            unique,
                        });
                    }
                }
                continue;
            }
            if line.starts_with("@@") {
                continue;
            }

            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 2 {
                continue;
            }
            let field = parts[0].to_owned();
            let raw_type = parts[1];

            if line.contains("@relation(") {
                if let Some(fields_pos) = line.find("fields:")
                    && let Some((f_cols, _)) = extract_balanced_block(&line[fields_pos..], '[', ']')
                    && let Some(refs_pos) = line.find("references:")
                    && let Some((r_cols, _)) = extract_balanced_block(&line[refs_pos..], '[', ']')
                {
                    let from_col = clean_ident(f_cols.split(',').next().unwrap_or(""));
                    let to_col = clean_ident(r_cols.split(',').next().unwrap_or("id"));
                    let target_model = raw_type.trim_end_matches('?').trim_end_matches("[]");
                    if !from_col.is_empty() {
                        foreign_keys.push(DbForeignKeySpec {
                            name: Some(field.clone()),
                            from_column: from_col,
                            to_table: target_model.to_owned(),
                            to_column: to_col,
                            on_delete: None,
                            cardinality: "1:N".to_owned(),
                        });
                    }
                }
                continue;
            }

            // Skip reverse 1:N relation arrays (`posts Post[]`)
            if raw_type.ends_with("[]") {
                continue;
            }

            let nullable = raw_type.ends_with('?');
            let data_type = raw_type.trim_end_matches('?').to_owned();
            let primary_key = line.contains("@id");
            let unique = line.contains("@unique");
            let default_value = line
                .find("@default(")
                .and_then(|p| extract_balanced_block(&line[p..], '(', ')'))
                .map(|(v, _)| v);

            columns.push(DbColumnSpec {
                name: field,
                data_type,
                nullable,
                primary_key,
                unique,
                default_value,
                references: None,
                comment: None,
            });
        }

        for fk in &foreign_keys {
            if let Some(col) = columns.iter_mut().find(|c| c.name == fk.from_column) {
                col.references = Some(format!("{}.{}", fk.to_table, fk.to_column));
            }
        }

        tables.insert(
            table_name.clone(),
            DbTableSpec {
                name: table_name,
                schema: None,
                source_file: Some(rel.to_owned()),
                description: None,
                columns,
                foreign_keys,
                indexes,
            },
        );
        cursor = abs + 6 + brace + consumed;
    }
}

#[allow(clippy::too_many_lines)]
fn parse_typeorm_entity(rel: &str, content: &str, tables: &mut BTreeMap<String, DbTableSpec>) {
    if !content.contains("@Entity") {
        return;
    }
    let Some(entity_pos) = content.find("@Entity") else {
        return;
    };
    let after_entity = &content[entity_pos..];
    let mut table_name = String::new();
    if let Some((arg, _)) = extract_balanced_block(after_entity, '(', ')') {
        let trimmed = arg.trim();
        if trimmed.starts_with('\'') || trimmed.starts_with('"') {
            table_name = clean_ident(trimmed.split(',').next().unwrap_or(trimmed));
        } else if let Some(name_pos) = trimmed.find("name:") {
            let tail = trimmed[name_pos + 5..].trim();
            table_name = clean_ident(tail.split([',', '}']).next().unwrap_or(""));
        }
    }
    if table_name.is_empty()
        && let Some(class_pos) = after_entity.find("class ")
    {
        let cls = after_entity[class_pos + 6..]
            .split_whitespace()
            .next()
            .unwrap_or("entity");
        table_name = cls.trim_end_matches("Entity").to_ascii_lowercase();
    }
    if table_name.is_empty() {
        return;
    }

    let Some(class_pos) = after_entity.find("class ") else {
        return;
    };
    let Some((body, _)) = extract_balanced_block(&after_entity[class_pos..], '{', '}') else {
        return;
    };

    let mut columns = Vec::new();
    let mut foreign_keys = Vec::new();
    let mut indexes = Vec::new();

    // Class-level @Index decorators
    let class_header = &content[..entity_pos + class_pos];
    for line in class_header.lines() {
        let t = line.trim();
        if t.starts_with("@Index(")
            && let Some((cols_raw, _)) = extract_balanced_block(t, '[', ']')
        {
            let cols: Vec<String> = cols_raw
                .split(',')
                .map(clean_ident)
                .filter(|s| !s.is_empty())
                .collect();
            if !cols.is_empty() {
                indexes.push(DbIndexSpec {
                    name: format!("idx_{}_{}", table_name, cols.join("_")),
                    columns: cols,
                    unique: t.contains("unique: true"),
                });
            }
        }
    }

    let mut pending_decorators: Vec<String> = Vec::new();
    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("//") || line.starts_with('*') {
            continue;
        }
        if line.starts_with('@') {
            pending_decorators.push(line.to_owned());
            continue;
        }
        if pending_decorators.is_empty() {
            continue;
        }
        // Property declaration line: e.g. `email: string;` or `paidAt?: Date | null;`
        let joined_dec = pending_decorators.join(" ");
        pending_decorators.clear();

        let Some((lhs, rhs)) = line.split_once(':') else {
            continue;
        };
        let prop_name = lhs
            .trim()
            .trim_start_matches("readonly ")
            .trim_end_matches('?')
            .trim_end_matches('!')
            .trim()
            .to_owned();
        if prop_name.is_empty() || prop_name.contains('(') {
            continue;
        }
        let ts_type = rhs
            .split([';', '='])
            .next()
            .unwrap_or("string")
            .trim()
            .to_owned();

        if joined_dec.contains("@ManyToOne") || joined_dec.contains("@OneToOne") {
            let target = extract_typeorm_relation_target(&joined_dec).unwrap_or_else(|| {
                ts_type
                    .split('|')
                    .next()
                    .unwrap_or("unknown")
                    .trim()
                    .to_owned()
            });
            let fk_col = extract_typeorm_join_column(&joined_dec)
                .unwrap_or_else(|| format!("{prop_name}_id"));
            foreign_keys.push(DbForeignKeySpec {
                name: Some(prop_name.clone()),
                from_column: fk_col.clone(),
                to_table: target.to_ascii_lowercase(),
                to_column: "id".to_owned(),
                on_delete: extract_typeorm_option(&joined_dec, "onDelete"),
                cardinality: if joined_dec.contains("@OneToOne") {
                    "1:1".to_owned()
                } else {
                    "1:N".to_owned()
                },
            });
            if !columns.iter().any(|c: &DbColumnSpec| c.name == fk_col) {
                columns.push(DbColumnSpec {
                    name: fk_col,
                    data_type: "uuid".to_owned(),
                    nullable: joined_dec.contains("nullable: true") || lhs.contains('?'),
                    primary_key: false,
                    unique: joined_dec.contains("@OneToOne"),
                    default_value: None,
                    references: Some(format!("{}.id", target.to_ascii_lowercase())),
                    comment: None,
                });
            }
            continue;
        }

        if joined_dec.contains("@OneToMany") || joined_dec.contains("@ManyToMany") {
            continue;
        }

        let is_pk =
            joined_dec.contains("@PrimaryGeneratedColumn") || joined_dec.contains("@PrimaryColumn");
        let is_col = is_pk
            || joined_dec.contains("@Column")
            || joined_dec.contains("@CreateDateColumn")
            || joined_dec.contains("@UpdateDateColumn")
            || joined_dec.contains("@DeleteDateColumn");
        if !is_col {
            continue;
        }

        let col_name = extract_typeorm_option(&joined_dec, "name").unwrap_or(prop_name);
        let data_type = extract_typeorm_option(&joined_dec, "type").unwrap_or_else(|| {
            if joined_dec.contains("DateColumn") {
                "timestamptz".to_owned()
            } else if joined_dec.contains("'uuid'") || joined_dec.contains("\"uuid\"") {
                "uuid".to_owned()
            } else {
                map_ts_type_to_sql(&ts_type)
            }
        });
        let nullable = !is_pk
            && (joined_dec.contains("nullable: true")
                || lhs.contains('?')
                || ts_type.contains("null")
                || joined_dec.contains("@DeleteDateColumn"));
        let unique = joined_dec.contains("unique: true");
        let default_value = extract_typeorm_option(&joined_dec, "default");

        if joined_dec.contains("@Index") {
            indexes.push(DbIndexSpec {
                name: format!("idx_{table_name}_{col_name}"),
                columns: vec![col_name.clone()],
                unique,
            });
        }

        if !columns.iter().any(|c| c.name == col_name) {
            columns.push(DbColumnSpec {
                name: col_name,
                data_type,
                nullable,
                primary_key: is_pk,
                unique,
                default_value,
                references: None,
                comment: None,
            });
        }
    }

    tables.insert(
        table_name.clone(),
        DbTableSpec {
            name: table_name,
            schema: None,
            source_file: Some(rel.to_owned()),
            description: None,
            columns,
            foreign_keys,
            indexes,
        },
    );
}

fn extract_typeorm_relation_target(dec: &str) -> Option<String> {
    let arrow = dec.find("=>")?;
    let tail = dec[arrow + 2..].trim();
    let ident: String = tail
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if ident.is_empty() {
        None
    } else {
        Some(ident.trim_end_matches("Entity").to_owned())
    }
}

fn extract_typeorm_join_column(dec: &str) -> Option<String> {
    let pos = dec.find("@JoinColumn")?;
    extract_typeorm_option(&dec[pos..], "name")
}

fn extract_typeorm_option(dec: &str, key: &str) -> Option<String> {
    let needle = format!("{key}:");
    let pos = dec.find(&needle)?;
    let tail = dec[pos + needle.len()..].trim();
    let raw = tail.split([',', '}', ')']).next()?.trim();
    let clean = clean_ident(raw);
    if clean.is_empty() { None } else { Some(clean) }
}

fn map_ts_type_to_sql(ts_type: &str) -> String {
    let base = ts_type
        .split('|')
        .next()
        .unwrap_or("text")
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "string" => "varchar".to_owned(),
        "number" => "integer".to_owned(),
        "boolean" => "boolean".to_owned(),
        "date" => "timestamptz".to_owned(),
        _ => base,
    }
}

fn parse_drizzle_content(rel: &str, content: &str, tables: &mut BTreeMap<String, DbTableSpec>) {
    for fn_name in ["pgTable(", "sqliteTable(", "mysqlTable("] {
        let mut cursor = 0usize;
        while let Some(pos) = content[cursor..].find(fn_name) {
            let abs = cursor + pos;
            let rest = &content[abs + fn_name.len()..];
            let Some((raw_name, after_comma)) = rest.split_once(',') else {
                cursor = abs + fn_name.len();
                continue;
            };
            let table_name = clean_ident(raw_name);
            let Some((body, consumed)) = extract_balanced_block(after_comma, '{', '}') else {
                cursor = abs + fn_name.len();
                continue;
            };
            if table_name.is_empty() {
                cursor = abs + fn_name.len();
                continue;
            }
            let mut columns = Vec::new();
            let mut foreign_keys = Vec::new();
            for item in split_top_level_commas(&body) {
                let Some((col_key, rhs)) = item.split_once(':') else {
                    continue;
                };
                let col_name = clean_ident(col_key);
                if col_name.is_empty() {
                    continue;
                }
                let data_type = rhs
                    .trim()
                    .split('(')
                    .next()
                    .unwrap_or("text")
                    .trim()
                    .to_owned();
                let primary_key = rhs.contains(".primaryKey(");
                let nullable = !primary_key && !rhs.contains(".notNull(");
                let unique = rhs.contains(".unique(");
                let mut references = None;
                if let Some(ref_pos) = rhs.find(".references(")
                    && let Some(arrow) = rhs[ref_pos..].find("=>")
                {
                    let target_raw = rhs[ref_pos + arrow + 2..]
                        .split([')', ','])
                        .next()
                        .unwrap_or("")
                        .trim();
                    if let Some((to_table, to_col)) = target_raw.split_once('.') {
                        let to_t = clean_ident(to_table);
                        let to_c = clean_ident(to_col);
                        references = Some(format!("{to_t}.{to_c}"));
                        foreign_keys.push(DbForeignKeySpec {
                            name: None,
                            from_column: col_name.clone(),
                            to_table: to_t,
                            to_column: to_c,
                            on_delete: None,
                            cardinality: "1:N".to_owned(),
                        });
                    }
                }
                columns.push(DbColumnSpec {
                    name: col_name,
                    data_type,
                    nullable,
                    primary_key,
                    unique,
                    default_value: None,
                    references,
                    comment: None,
                });
            }
            tables.insert(
                table_name.clone(),
                DbTableSpec {
                    name: table_name,
                    schema: None,
                    source_file: Some(rel.to_owned()),
                    description: None,
                    columns,
                    foreign_keys,
                    indexes: Vec::new(),
                },
            );
            cursor = abs + fn_name.len() + raw_name.len() + 1 + consumed;
        }
    }
}

pub fn introspect_db_schema(
    root_dir: &Path,
    params: &DbIntrospectParams,
) -> Result<DbSchemaSpec, String> {
    let base = params
        .path
        .as_deref()
        .map(PathBuf::from)
        .map(|p| if p.is_absolute() { p } else { root_dir.join(p) })
        .unwrap_or_else(|| root_dir.to_path_buf());
    let format = params.format.unwrap_or(DbSourceFormat::Auto);
    let max_files = params
        .max_files
        .map(|v| usize::try_from(v).unwrap_or(DEFAULT_MAX_SCHEMA_FILES))
        .unwrap_or(DEFAULT_MAX_SCHEMA_FILES);

    let files = if let Some(git_ref) = params.git_ref.as_deref() {
        read_schema_files_from_git(&base, git_ref, format, max_files)?
    } else {
        read_schema_files_from_fs(&base, format, max_files)
    };

    let mut tables: BTreeMap<String, DbTableSpec> = BTreeMap::new();
    let mut detected_formats: BTreeSet<&'static str> = BTreeSet::new();
    let mut warnings = Vec::new();

    for (rel, content) in files {
        let lower = rel.to_ascii_lowercase();
        if lower.ends_with(".json")
            && let Ok(spec) = serde_json::from_str::<DbSchemaSpec>(&content)
        {
            detected_formats.insert("json");
            for t in spec.tables {
                tables.insert(t.name.clone(), t);
            }
            continue;
        }
        if lower.ends_with(".prisma") {
            detected_formats.insert("prisma");
            parse_prisma_content(&rel, &content, &mut tables);
        } else if lower.ends_with(".entity.ts") {
            detected_formats.insert("typeorm");
            parse_typeorm_entity(&rel, &content, &mut tables);
        } else if lower.ends_with(".sql") {
            detected_formats.insert("sql");
            parse_sql_content(&rel, &content, &mut tables);
        } else if lower.ends_with(".ts")
            && (content.contains("pgTable(")
                || content.contains("sqliteTable(")
                || content.contains("mysqlTable("))
        {
            detected_formats.insert("drizzle");
            parse_drizzle_content(&rel, &content, &mut tables);
        }
    }

    if tables.is_empty() {
        warnings.push(
            "No tables detected in scanned files (checked SQL, Prisma, TypeORM entities, and Drizzle)."
                .to_owned(),
        );
    }

    let source_format = if detected_formats.is_empty() {
        "none".to_owned()
    } else {
        detected_formats.into_iter().collect::<Vec<_>>().join("+")
    };
    let name = params
        .git_ref
        .as_deref()
        .map(|r| format!("Schema @ {r}"))
        .unwrap_or_else(|| {
            base.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "Workspace Schema".to_owned())
        });

    Ok(DbSchemaSpec {
        name,
        dialect: "postgresql".to_owned(),
        source_format,
        tables: tables.into_values().collect(),
        warnings,
    })
}

fn fk_key(fk: &DbForeignKeySpec) -> String {
    format!(
        "{}->{}.{}",
        fk.from_column.to_ascii_lowercase(),
        fk.to_table.to_ascii_lowercase(),
        fk.to_column.to_ascii_lowercase()
    )
}

fn idx_key(idx: &DbIndexSpec) -> String {
    format!(
        "{}:{}",
        if idx.unique { "u" } else { "i" },
        idx.columns
            .iter()
            .map(|c| c.to_ascii_lowercase())
            .collect::<Vec<_>>()
            .join(",")
    )
}

fn table_has_covering_index(table: &DbTableSpec, col_name: &str) -> bool {
    if table
        .columns
        .iter()
        .any(|c| c.name.eq_ignore_ascii_case(col_name) && (c.primary_key || c.unique))
    {
        return true;
    }
    table.indexes.iter().any(|idx| {
        idx.columns
            .first()
            .is_some_and(|first| first.eq_ignore_ascii_case(col_name))
    })
}

#[allow(clippy::too_many_lines)]
pub fn diff_db_schemas(before: &DbSchemaSpec, after: &DbSchemaSpec) -> DbSchemaDiff {
    let before_map: BTreeMap<String, &DbTableSpec> = before
        .tables
        .iter()
        .map(|t| (t.name.to_ascii_lowercase(), t))
        .collect();
    let after_map: BTreeMap<String, &DbTableSpec> = after
        .tables
        .iter()
        .map(|t| (t.name.to_ascii_lowercase(), t))
        .collect();

    let mut all_names: BTreeSet<String> = BTreeSet::new();
    all_names.extend(before_map.keys().cloned());
    all_names.extend(after_map.keys().cloned());

    let mut table_diffs = Vec::new();
    let mut risks = Vec::new();
    let mut sql_lines = Vec::new();

    let mut added_tables: u32 = 0;
    let mut removed_tables: u32 = 0;
    let mut modified_tables: u32 = 0;
    let mut unchanged_tables: u32 = 0;

    for key in all_names {
        match (before_map.get(&key), after_map.get(&key)) {
            (None, Some(after_t)) => {
                added_tables = added_tables.saturating_add(1);
                let col_diffs: Vec<DbColumnDiff> = after_t
                    .columns
                    .iter()
                    .map(|c| DbColumnDiff {
                        column_name: c.name.clone(),
                        change: DbChangeKind::Added,
                        before: None,
                        after: Some(c.clone()),
                        details: vec![format!(
                            "{}{}",
                            c.data_type,
                            if c.nullable { "" } else { " NOT NULL" }
                        )],
                    })
                    .collect();

                for fk in &after_t.foreign_keys {
                    if !table_has_covering_index(after_t, &fk.from_column) {
                        risks.push(DbMigrationRisk {
                            severity: DbRiskSeverity::Medium,
                            table: after_t.name.clone(),
                            column: Some(fk.from_column.clone()),
                            code: "UNINDEXED_FK".to_owned(),
                            message: format!(
                                "New foreign key {}.{} -> {}.{} has no covering index.",
                                after_t.name, fk.from_column, fk.to_table, fk.to_column
                            ),
                        });
                    }
                }

                sql_lines.push(render_create_table_sql(after_t));
                table_diffs.push(DbTableDiff {
                    table_name: after_t.name.clone(),
                    change: DbChangeKind::Added,
                    column_diffs: col_diffs,
                    added_foreign_keys: after_t.foreign_keys.clone(),
                    removed_foreign_keys: Vec::new(),
                    added_indexes: after_t.indexes.clone(),
                    removed_indexes: Vec::new(),
                });
            }
            (Some(before_t), None) => {
                removed_tables = removed_tables.saturating_add(1);
                risks.push(DbMigrationRisk {
                    severity: DbRiskSeverity::High,
                    table: before_t.name.clone(),
                    column: None,
                    code: "DROP_TABLE".to_owned(),
                    message: format!(
                        "Dropping table '{}' permanently deletes all rows; verify backup/expand-contract rollout.",
                        before_t.name
                    ),
                });
                sql_lines.push(format!(
                    "-- HIGH RISK: verify no live code reads this table\nDROP TABLE IF EXISTS \"{}\";",
                    before_t.name
                ));
                table_diffs.push(DbTableDiff {
                    table_name: before_t.name.clone(),
                    change: DbChangeKind::Removed,
                    column_diffs: before_t
                        .columns
                        .iter()
                        .map(|c| DbColumnDiff {
                            column_name: c.name.clone(),
                            change: DbChangeKind::Removed,
                            before: Some(c.clone()),
                            after: None,
                            details: vec!["table dropped".to_owned()],
                        })
                        .collect(),
                    added_foreign_keys: Vec::new(),
                    removed_foreign_keys: before_t.foreign_keys.clone(),
                    added_indexes: Vec::new(),
                    removed_indexes: before_t.indexes.clone(),
                });
            }
            (Some(before_t), Some(after_t)) => {
                let b_cols: BTreeMap<String, &DbColumnSpec> = before_t
                    .columns
                    .iter()
                    .map(|c| (c.name.to_ascii_lowercase(), c))
                    .collect();
                let a_cols: BTreeMap<String, &DbColumnSpec> = after_t
                    .columns
                    .iter()
                    .map(|c| (c.name.to_ascii_lowercase(), c))
                    .collect();

                let mut col_names: BTreeSet<String> = BTreeSet::new();
                col_names.extend(b_cols.keys().cloned());
                col_names.extend(a_cols.keys().cloned());

                let mut col_diffs = Vec::new();
                for ck in col_names {
                    match (b_cols.get(&ck), a_cols.get(&ck)) {
                        (None, Some(ac)) => {
                            if !ac.nullable && ac.default_value.is_none() {
                                risks.push(DbMigrationRisk {
                                    severity: DbRiskSeverity::High,
                                    table: after_t.name.clone(),
                                    column: Some(ac.name.clone()),
                                    code: "NOT_NULL_NO_DEFAULT".to_owned(),
                                    message: format!(
                                        "Adding NOT NULL column '{}.{}' without a DEFAULT fails on non-empty tables.",
                                        after_t.name, ac.name
                                    ),
                                });
                            }
                            sql_lines.push(format!(
                                "ALTER TABLE \"{}\" ADD COLUMN \"{}\" {}{}{};",
                                after_t.name,
                                ac.name,
                                ac.data_type,
                                if ac.nullable { "" } else { " NOT NULL" },
                                ac.default_value
                                    .as_deref()
                                    .map(|d| format!(" DEFAULT {d}"))
                                    .unwrap_or_default()
                            ));
                            col_diffs.push(DbColumnDiff {
                                column_name: ac.name.clone(),
                                change: DbChangeKind::Added,
                                before: None,
                                after: Some((*ac).clone()),
                                details: vec![format!("added ({})", ac.data_type)],
                            });
                        }
                        (Some(bc), None) => {
                            risks.push(DbMigrationRisk {
                                severity: DbRiskSeverity::High,
                                table: before_t.name.clone(),
                                column: Some(bc.name.clone()),
                                code: "DROP_COLUMN".to_owned(),
                                message: format!(
                                    "Dropping column '{}.{}' destroys existing data and can break rolling deploys.",
                                    before_t.name, bc.name
                                ),
                            });
                            sql_lines.push(format!(
                                "-- HIGH RISK: drop column after app stops reading it\nALTER TABLE \"{}\" DROP COLUMN \"{}\";",
                                before_t.name, bc.name
                            ));
                            col_diffs.push(DbColumnDiff {
                                column_name: bc.name.clone(),
                                change: DbChangeKind::Removed,
                                before: Some((*bc).clone()),
                                after: None,
                                details: vec![format!("removed ({})", bc.data_type)],
                            });
                        }
                        (Some(bc), Some(ac)) => {
                            let mut details = Vec::new();
                            if !bc.data_type.eq_ignore_ascii_case(&ac.data_type) {
                                details.push(format!("type: {} -> {}", bc.data_type, ac.data_type));
                                risks.push(DbMigrationRisk {
                                    severity: DbRiskSeverity::Medium,
                                    table: after_t.name.clone(),
                                    column: Some(ac.name.clone()),
                                    code: "TYPE_CHANGE".to_owned(),
                                    message: format!(
                                        "Changing '{}.{}' from {} to {} may lock table or require explicit cast.",
                                        after_t.name, ac.name, bc.data_type, ac.data_type
                                    ),
                                });
                                sql_lines.push(format!(
                                    "ALTER TABLE \"{}\" ALTER COLUMN \"{}\" TYPE {};",
                                    after_t.name, ac.name, ac.data_type
                                ));
                            }
                            if bc.nullable != ac.nullable {
                                details
                                    .push(format!("nullable: {} -> {}", bc.nullable, ac.nullable));
                                if bc.nullable && !ac.nullable && ac.default_value.is_none() {
                                    risks.push(DbMigrationRisk {
                                        severity: DbRiskSeverity::High,
                                        table: after_t.name.clone(),
                                        column: Some(ac.name.clone()),
                                        code: "NOT_NULL_TIGHTENED".to_owned(),
                                        message: format!(
                                            "Setting '{}.{}' to NOT NULL fails if NULL rows exist; backfill first.",
                                            after_t.name, ac.name
                                        ),
                                    });
                                }
                                sql_lines.push(format!(
                                    "ALTER TABLE \"{}\" ALTER COLUMN \"{}\" {} NOT NULL;",
                                    after_t.name,
                                    ac.name,
                                    if ac.nullable { "DROP" } else { "SET" }
                                ));
                            }
                            if bc.unique != ac.unique {
                                details.push(format!("unique: {} -> {}", bc.unique, ac.unique));
                            }
                            if bc.default_value != ac.default_value {
                                details.push(format!(
                                    "default: {} -> {}",
                                    bc.default_value.as_deref().unwrap_or("none"),
                                    ac.default_value.as_deref().unwrap_or("none")
                                ));
                            }
                            if !details.is_empty() {
                                col_diffs.push(DbColumnDiff {
                                    column_name: ac.name.clone(),
                                    change: DbChangeKind::Modified,
                                    before: Some((*bc).clone()),
                                    after: Some((*ac).clone()),
                                    details,
                                });
                            }
                        }
                        (None, None) => {}
                    }
                }

                let b_fks: BTreeSet<String> = before_t.foreign_keys.iter().map(fk_key).collect();
                let a_fks: BTreeSet<String> = after_t.foreign_keys.iter().map(fk_key).collect();
                let added_fks: Vec<DbForeignKeySpec> = after_t
                    .foreign_keys
                    .iter()
                    .filter(|fk| !b_fks.contains(&fk_key(fk)))
                    .cloned()
                    .collect();
                let removed_fks: Vec<DbForeignKeySpec> = before_t
                    .foreign_keys
                    .iter()
                    .filter(|fk| !a_fks.contains(&fk_key(fk)))
                    .cloned()
                    .collect();

                for fk in &added_fks {
                    if !table_has_covering_index(after_t, &fk.from_column) {
                        risks.push(DbMigrationRisk {
                            severity: DbRiskSeverity::Medium,
                            table: after_t.name.clone(),
                            column: Some(fk.from_column.clone()),
                            code: "UNINDEXED_FK".to_owned(),
                            message: format!(
                                "Added foreign key {}.{} -> {}.{} has no covering index.",
                                after_t.name, fk.from_column, fk.to_table, fk.to_column
                            ),
                        });
                    }
                }

                let b_idxs: BTreeSet<String> = before_t.indexes.iter().map(idx_key).collect();
                let a_idxs: BTreeSet<String> = after_t.indexes.iter().map(idx_key).collect();
                let added_indexes: Vec<DbIndexSpec> = after_t
                    .indexes
                    .iter()
                    .filter(|i| !b_idxs.contains(&idx_key(i)))
                    .cloned()
                    .collect();
                let removed_indexes: Vec<DbIndexSpec> = before_t
                    .indexes
                    .iter()
                    .filter(|i| !a_idxs.contains(&idx_key(i)))
                    .cloned()
                    .collect();

                for idx in &added_indexes {
                    sql_lines.push(format!(
                        "CREATE {}INDEX \"{}\" ON \"{}\" ({});",
                        if idx.unique { "UNIQUE " } else { "" },
                        idx.name,
                        after_t.name,
                        idx.columns
                            .iter()
                            .map(|c| format!("\"{c}\""))
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }

                let changed = !col_diffs.is_empty()
                    || !added_fks.is_empty()
                    || !removed_fks.is_empty()
                    || !added_indexes.is_empty()
                    || !removed_indexes.is_empty();

                if changed {
                    modified_tables = modified_tables.saturating_add(1);
                    table_diffs.push(DbTableDiff {
                        table_name: after_t.name.clone(),
                        change: DbChangeKind::Modified,
                        column_diffs: col_diffs,
                        added_foreign_keys: added_fks,
                        removed_foreign_keys: removed_fks,
                        added_indexes,
                        removed_indexes,
                    });
                } else {
                    unchanged_tables = unchanged_tables.saturating_add(1);
                }
            }
            (None, None) => {}
        }
    }

    let migration_sql_preview = if sql_lines.is_empty() {
        "-- No schema differences detected.\n".to_owned()
    } else {
        sql_lines.join("\n\n")
    };

    let mut md = format!(
        "### Database Schema Diff: {} -> {}\n- Tables: +{} added, ~{} modified, -{} removed, {} unchanged\n- Migration risks: {}\n",
        before.name,
        after.name,
        added_tables,
        modified_tables,
        removed_tables,
        unchanged_tables,
        risks.len()
    );
    if !risks.is_empty() {
        md.push_str("\n#### Risk Flags\n");
        for r in &risks {
            let sev = match r.severity {
                DbRiskSeverity::High => "HIGH",
                DbRiskSeverity::Medium => "MEDIUM",
                DbRiskSeverity::Low => "LOW",
            };
            md.push_str(&format!("- [{sev}] `{}`: {}\n", r.code, r.message));
        }
    }

    DbSchemaDiff {
        before_name: before.name.clone(),
        after_name: after.name.clone(),
        added_tables,
        removed_tables,
        modified_tables,
        unchanged_tables,
        table_diffs,
        risks,
        migration_sql_preview,
        summary_markdown: md,
    }
}

fn render_create_table_sql(t: &DbTableSpec) -> String {
    let mut defs = Vec::new();
    for c in &t.columns {
        let mut line = format!("  \"{}\" {}", c.name, c.data_type);
        if c.primary_key {
            line.push_str(" PRIMARY KEY");
        } else if !c.nullable {
            line.push_str(" NOT NULL");
        }
        if c.unique && !c.primary_key {
            line.push_str(" UNIQUE");
        }
        if let Some(ref d) = c.default_value {
            line.push_str(&format!(" DEFAULT {d}"));
        }
        defs.push(line);
    }
    for fk in &t.foreign_keys {
        let mut line = format!(
            "  FOREIGN KEY (\"{}\") REFERENCES \"{}\" (\"{}\")",
            fk.from_column, fk.to_table, fk.to_column
        );
        if let Some(ref on_del) = fk.on_delete {
            line.push_str(&format!(" ON DELETE {on_del}"));
        }
        defs.push(line);
    }
    format!("CREATE TABLE \"{}\" (\n{}\n);", t.name, defs.join(",\n"))
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn json_for_inline_script<T: serde::Serialize>(value: &T) -> Result<String, String> {
    let raw = serde_json::to_string(value).map_err(|e| format!("json serialize failed: {e}"))?;
    Ok(raw
        .replace("</", "<\\/")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029"))
}

/// Render an interactive, self-contained HTML Database ERD or Before/After Schema Diff diagram
/// pre-wired with Harpia Collab's Spatial Review bridge (`data-harpia-artifact="db-diagram"`).
#[allow(clippy::too_many_lines)]
pub fn render_db_diagram(
    root_dir: &Path,
    params: &DbDiagramRenderParams,
) -> Result<DbDiagramResult, String> {
    render_db_diagram_in_roots(root_dir, &[root_dir.to_path_buf()], params)
}

#[allow(clippy::too_many_lines)]
pub fn render_db_diagram_in_roots(
    root_dir: &Path,
    allowed_roots: &[PathBuf],
    params: &DbDiagramRenderParams,
) -> Result<DbDiagramResult, String> {
    let (before_schema, after_schema) =
        match (&params.before_schema, &params.after_schema, &params.schema) {
            (Some(before), Some(after), _) => (Some(before.clone()), after.clone()),
            (None, Some(after), _) => (None, after.clone()),
            (None, None, Some(single)) => (None, single.clone()),
            (Some(before), None, Some(after)) => (Some(before.clone()), after.clone()),
            _ => {
                let current = introspect_db_schema(
                    root_dir,
                    &DbIntrospectParams {
                        workspace_id: params.workspace_id.clone(),
                        path: params.path.clone(),
                        git_ref: None,
                        format: Some(DbSourceFormat::Auto),
                        max_files: None,
                    },
                )?;
                let before = if let Some(ref git_ref) = params.before_git_ref {
                    Some(introspect_db_schema(
                        root_dir,
                        &DbIntrospectParams {
                            workspace_id: params.workspace_id.clone(),
                            path: params.path.clone(),
                            git_ref: Some(git_ref.clone()),
                            format: Some(DbSourceFormat::Auto),
                            max_files: None,
                        },
                    )?)
                } else {
                    None
                };
                (before, current)
            }
        };

    let diff = before_schema
        .as_ref()
        .map(|before| diff_db_schemas(before, &after_schema));
    let mode = if diff.is_some() { "diff" } else { "new" };

    let payload = serde_json::json!({
        "title": params.title,
        "description": params.description,
        "mode": mode,
        "before": before_schema,
        "after": after_schema,
        "diff": diff,
    });
    let payload_json = json_for_inline_script(&payload)?;
    let title_esc = escape_html(&params.title);

    let html = format!(
        r##"<!DOCTYPE html>
<html lang="en" data-harpia-artifact="db-diagram" data-db-mode="{mode}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{title_esc} - Harpia Database Diagram</title>
<style>
  :root {{
    color-scheme: dark;
    --bg: #0f1115;
    --surface: #151922;
    --surface-2: #1b212d;
    --border: rgba(255,255,255,0.1);
    --text: #f4f4f5;
    --muted: #a1a1aa;
    --accent: #d9531e;
    --add: #10b981;
    --del: #f43f5e;
    --mod: #f59e0b;
  }}
  * {{ box-sizing: border-box; }}
  html, body {{
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
    overflow: hidden;
  }}
  .app {{ display: flex; flex-direction: column; width: 100%; height: 100%; }}
  .topbar {{
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 14px; border-bottom: 1px solid var(--border); background: #12151d;
    flex-wrap: wrap; z-index: 20;
  }}
  .title-group {{ display: flex; align-items: center; gap: 8px; min-width: 0; }}
  .badge {{
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px;
    font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em;
    border: 1px solid rgba(217,83,30,0.45); background: rgba(217,83,30,0.16); color: #fdba74;
  }}
  .title {{ font-size: 13px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
  .stats {{ font-size: 11px; color: var(--muted); display: flex; align-items: center; gap: 8px; }}
  .stat-add {{ color: #6ee7b7; font-weight: 600; }}
  .stat-mod {{ color: #fcd34d; font-weight: 600; }}
  .stat-del {{ color: #fda4af; font-weight: 600; }}
  .controls {{ display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }}
  .seg {{
    display: inline-flex; padding: 2px; border-radius: 8px;
    border: 1px solid var(--border); background: rgba(255,255,255,0.03);
  }}
  .seg button {{
    appearance: none; border: 0; background: transparent; color: var(--muted);
    padding: 4px 9px; font-size: 11px; font-weight: 600; border-radius: 6px; cursor: pointer;
  }}
  .seg button.active {{ background: var(--accent); color: #fff; }}
  .btn {{
    appearance: none; border: 1px solid var(--border); background: rgba(255,255,255,0.04);
    color: var(--text); padding: 4px 8px; font-size: 11px; font-weight: 600; border-radius: 7px;
    cursor: pointer;
  }}
  .btn:hover {{ background: rgba(255,255,255,0.09); }}
  .btn.active {{ border-color: var(--accent); color: #fdba74; background: rgba(217,83,30,0.15); }}
  .search {{
    width: 150px; padding: 4px 8px; border-radius: 7px; border: 1px solid var(--border);
    background: #0f1115; color: var(--text); font-size: 11px;
  }}
  .workspace {{ position: relative; flex: 1; min-height: 0; display: flex; overflow: hidden; }}
  .viewport {{
    position: relative; flex: 1; overflow: hidden; cursor: grab;
    background-image: radial-gradient(rgba(255,255,255,0.07) 1px, transparent 1px);
    background-size: 20px 20px;
  }}
  .viewport.panning {{ cursor: grabbing; }}
  .world {{ position: absolute; left: 0; top: 0; transform-origin: 0 0; }}
  svg.edges {{ position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }}
  .edge-path {{ fill: none; stroke: rgba(161,161,170,0.45); stroke-width: 1.8; }}
  .edge-path.highlight {{ stroke: #f97316; stroke-width: 2.6; }}
  .edge-path.added {{ stroke: var(--add); }}
  .edge-path.removed {{ stroke: var(--del); stroke-dasharray: 5 4; }}
  .edge-label {{ font-size: 10px; fill: #d4d4d8; font-family: ui-monospace, monospace; }}
  .table-card {{
    position: absolute; width: 270px; border-radius: 10px;
    background: var(--surface); border: 1px solid rgba(255,255,255,0.12);
    box-shadow: 0 10px 28px rgba(0,0,0,0.38); user-select: none;
    transition: opacity 120ms ease-out, border-color 120ms ease-out;
  }}
  .table-card.dim {{ opacity: 0.28; }}
  .table-card.selected {{ border-color: #f97316; box-shadow: 0 0 0 2px rgba(249,115,22,0.28); }}
  .table-card.chg-added {{ border-color: rgba(16,185,129,0.75); }}
  .table-card.chg-removed {{ border-color: rgba(244,63,94,0.75); opacity: 0.85; }}
  .table-card.chg-modified {{ border-color: rgba(245,158,11,0.75); }}
  .table-head {{
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 8px 10px; border-bottom: 1px solid var(--border); background: var(--surface-2);
    border-radius: 9px 9px 0 0; cursor: move;
  }}
  .table-name {{ font-size: 12px; font-weight: 700; font-family: ui-monospace, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }}
  .chg-pill {{
    font-size: 9px; font-weight: 700; padding: 1px 6px; border-radius: 999px;
    text-transform: uppercase; letter-spacing: 0.04em; shrink: 0;
  }}
  .chg-pill.added {{ background: rgba(16,185,129,0.2); color: #6ee7b7; }}
  .chg-pill.removed {{ background: rgba(244,63,94,0.2); color: #fda4af; }}
  .chg-pill.modified {{ background: rgba(245,158,11,0.2); color: #fcd34d; }}
  .cols {{ padding: 4px 0; }}
  .col-row {{
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    padding: 4px 10px; font-size: 11px; border-left: 2px solid transparent;
  }}
  .col-row.added {{ background: rgba(16,185,129,0.12); border-left-color: var(--add); }}
  .col-row.removed {{ background: rgba(244,63,94,0.12); border-left-color: var(--del); text-decoration: line-through; color: #fda4af; }}
  .col-row.modified {{ background: rgba(245,158,11,0.12); border-left-color: var(--mod); }}
  .col-left {{ display: flex; align-items: center; gap: 5px; min-width: 0; }}
  .col-name {{ font-family: ui-monospace, monospace; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }}
  .col-type {{ font-family: ui-monospace, monospace; font-size: 10px; color: var(--muted); white-space: nowrap; }}
  .key-tag {{
    font-size: 9px; font-weight: 700; padding: 0 4px; border-radius: 4px;
    font-family: ui-monospace, monospace;
  }}
  .key-pk {{ background: rgba(217,83,30,0.22); color: #fdba74; }}
  .key-fk {{ background: rgba(56,189,248,0.18); color: #7dd3fc; }}
  .key-uq {{ background: rgba(168,85,247,0.18); color: #d8b4fe; }}
  .col-detail {{ padding: 0 10px 4px 14px; font-size: 10px; color: #fcd34d; font-family: ui-monospace, monospace; }}
  .idx-foot {{
    padding: 5px 10px; border-top: 1px solid rgba(255,255,255,0.06);
    font-size: 10px; color: var(--muted); font-family: ui-monospace, monospace;
  }}
  .split-wrap {{ display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); width: 100%; height: 100%; }}
  .split-pane {{ position: relative; border-right: 1px solid var(--border); overflow: auto; padding: 14px; }}
  .split-pane:last-child {{ border-right: 0; }}
  .split-heading {{ font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 10px; }}
  .split-grid {{ display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }}
  .split-grid .table-card {{ position: static; width: auto; }}
  .drawer {{
    width: 340px; max-width: 42vw; border-left: 1px solid var(--border); background: #12151d;
    display: flex; flex-direction: column; overflow: hidden;
  }}
  .drawer.hidden {{ display: none; }}
  .drawer-head {{ padding: 10px 12px; border-bottom: 1px solid var(--border); font-size: 12px; font-weight: 700; display: flex; justify-content: space-between; align-items: center; }}
  .drawer-body {{ flex: 1; overflow: auto; padding: 10px 12px; font-size: 11px; }}
  .risk-card {{
    border: 1px solid var(--border); border-radius: 8px; padding: 8px; margin-bottom: 8px;
    background: rgba(255,255,255,0.02);
  }}
  .risk-card.high {{ border-color: rgba(244,63,94,0.5); background: rgba(244,63,94,0.08); }}
  .risk-card.medium {{ border-color: rgba(245,158,11,0.5); background: rgba(245,158,11,0.08); }}
  pre.sql {{
    margin: 8px 0 0; padding: 10px; border-radius: 8px; border: 1px solid var(--border);
    background: #0b0d11; color: #e4e4e7; font-size: 10.5px; line-height: 1.5;
    overflow: auto; white-space: pre-wrap; word-break: break-word;
  }}
  .empty {{ padding: 40px; text-align: center; color: var(--muted); font-size: 13px; }}
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="title-group">
      <span class="badge" id="modeBadge">DB ERD</span>
      <span class="title">{title_esc}</span>
      <div class="stats" id="statsBar"></div>
    </div>
    <div class="controls">
      <div class="seg" id="viewSeg"></div>
      <input class="search" id="searchInput" type="search" placeholder="Filter table/column..." />
      <button type="button" class="btn" id="changedOnlyBtn" style="display:none">Changed Only</button>
      <button type="button" class="btn" id="zoomOutBtn">-</button>
      <button type="button" class="btn" id="fitBtn">Fit</button>
      <button type="button" class="btn" id="zoomInBtn">+</button>
      <button type="button" class="btn" id="drawerBtn">SQL & Risks</button>
    </div>
  </header>
  <div class="workspace">
    <div class="viewport" id="viewport">
      <div class="world" id="world">
        <svg class="edges" id="edgesSvg"></svg>
      </div>
    </div>
    <div class="split-wrap" id="splitView" style="display:none"></div>
    <aside class="drawer hidden" id="drawer">
      <div class="drawer-head">
        <span>Migration Risks & SQL Preview</span>
        <button type="button" class="btn" id="copySqlBtn">Copy SQL</button>
      </div>
      <div class="drawer-body" id="drawerBody"></div>
    </aside>
  </div>
</div>
<script>
(function() {{
  const PAYLOAD = {payload_json};
  const HAS_DIFF = Boolean(PAYLOAD.diff && PAYLOAD.before);
  const VIEWS = HAS_DIFF
    ? [{{ id: 1, key: 'diff', label: '1. Diff Overlay' }}, {{ id: 2, key: 'before', label: '2. Before' }}, {{ id: 3, key: 'after', label: '3. After' }}, {{ id: 4, key: 'split', label: '4. Split' }}]
    : [{{ id: 1, key: 'after', label: '1. ERD Canvas' }}];

  let activeView = 1;
  let searchQuery = '';
  let changedOnly = false;
  let selectedTable = null;
  let scale = 1;
  let panX = 36;
  let panY = 36;
  const positions = new Map();

  const viewport = document.getElementById('viewport');
  const world = document.getElementById('world');
  const edgesSvg = document.getElementById('edgesSvg');
  const splitView = document.getElementById('splitView');
  const viewSeg = document.getElementById('viewSeg');
  const statsBar = document.getElementById('statsBar');
  const modeBadge = document.getElementById('modeBadge');
  const searchInput = document.getElementById('searchInput');
  const changedOnlyBtn = document.getElementById('changedOnlyBtn');
  const drawer = document.getElementById('drawer');
  const drawerBody = document.getElementById('drawerBody');
  const drawerBtn = document.getElementById('drawerBtn');

  modeBadge.textContent = HAS_DIFF ? 'DB DIFF' : 'DB ERD';
  if (HAS_DIFF) {{
    changedOnlyBtn.style.display = 'inline-block';
    const d = PAYLOAD.diff;
    statsBar.innerHTML =
      '<span class="stat-add">+' + d.addedTables + ' added</span>' +
      '<span class="stat-mod">~' + d.modifiedTables + ' modified</span>' +
      '<span class="stat-del">-' + d.removedTables + ' removed</span>' +
      '<span>' + d.risks.length + ' risk(s)</span>';
  }} else {{
    const tCount = (PAYLOAD.after && PAYLOAD.after.tables ? PAYLOAD.after.tables.length : 0);
    const fkCount = (PAYLOAD.after && PAYLOAD.after.tables ? PAYLOAD.after.tables.reduce((a, t) => a + (t.foreignKeys ? t.foreignKeys.length : 0), 0) : 0);
    statsBar.textContent = tCount + ' tables · ' + fkCount + ' relations';
  }}

  VIEWS.forEach((v) => {{
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = v.label;
    btn.dataset.variant = String(v.id);
    btn.addEventListener('click', () => setView(v.id, true));
    viewSeg.appendChild(btn);
  }});

  function esc(s) {{
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }}

  function buildDrawer() {{
    let html = '';
    if (HAS_DIFF && PAYLOAD.diff) {{
      if (PAYLOAD.diff.risks.length > 0) {{
        html += '<div style="font-weight:700;margin-bottom:6px">Migration Risks</div>';
        PAYLOAD.diff.risks.forEach((r) => {{
          html += '<div class="risk-card ' + esc(r.severity) + '"><div><strong>[' + esc(r.severity.toUpperCase()) + '] ' + esc(r.code) + '</strong></div><div style="margin-top:3px;color:#d4d4d8">' + esc(r.message) + '</div></div>';
        }});
      }} else {{
        html += '<div class="risk-card">No high/medium migration risks detected.</div>';
      }}
      html += '<div style="font-weight:700;margin-top:10px">SQL Migration Preview</div>';
      html += '<pre class="sql" id="sqlPreview">' + esc(PAYLOAD.diff.migrationSqlPreview) + '</pre>';
    }} else {{
      const tables = (PAYLOAD.after && PAYLOAD.after.tables) || [];
      const ddl = tables.map((t) => {{
        const cols = t.columns.map((c) => '  "' + c.name + '" ' + c.dataType + (c.primaryKey ? ' PRIMARY KEY' : (c.nullable ? '' : ' NOT NULL')));
        return 'CREATE TABLE "' + t.name + '" (\n' + cols.join(',\n') + '\n);';
      }}).join('\n\n');
      html += '<div style="font-weight:700">Schema DDL Preview</div>';
      html += '<pre class="sql" id="sqlPreview">' + esc(ddl || '-- Empty schema') + '</pre>';
    }}
    drawerBody.innerHTML = html;
  }}

  function tableDiffMap() {{
    const map = new Map();
    if (PAYLOAD.diff && PAYLOAD.diff.tableDiffs) {{
      PAYLOAD.diff.tableDiffs.forEach((td) => map.set(td.tableName.toLowerCase(), td));
    }}
    return map;
  }}

  function getDisplayTables(viewKey) {{
    const diffMap = tableDiffMap();
    if (viewKey === 'before' && PAYLOAD.before) {{
      return PAYLOAD.before.tables.map((t) => ({{ table: t, change: null, diff: null }}));
    }}
    if (viewKey === 'after') {{
      return (PAYLOAD.after.tables || []).map((t) => ({{ table: t, change: null, diff: null }}));
    }}
    // Diff Overlay merges after tables + removed before tables
    const merged = [];
    const seen = new Set();
    (PAYLOAD.after.tables || []).forEach((t) => {{
      const k = t.name.toLowerCase();
      seen.add(k);
      const td = diffMap.get(k) || null;
      merged.push({{ table: t, change: td ? td.change : 'unchanged', diff: td }});
    }});
    if (PAYLOAD.before) {{
      PAYLOAD.before.tables.forEach((t) => {{
        const k = t.name.toLowerCase();
        if (!seen.has(k)) {{
          const td = diffMap.get(k) || null;
          merged.push({{ table: t, change: 'removed', diff: td }});
        }}
      }});
    }}
    return merged;
  }}

  function matchesFilter(item) {{
    if (changedOnly && (!item.change || item.change === 'unchanged')) return false;
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    if (item.table.name.toLowerCase().includes(q)) return true;
    return (item.table.columns || []).some((c) => c.name.toLowerCase().includes(q));
  }}

  function buildTableCardHtml(item) {{
    const t = item.table;
    const td = item.diff;
    const colDiffByName = new Map();
    const removedCols = [];
    if (td && td.columnDiffs) {{
      td.columnDiffs.forEach((cd) => {{
        colDiffByName.set(cd.columnName.toLowerCase(), cd);
        if (cd.change === 'removed' && cd.before && item.change !== 'removed') {{
          removedCols.push(cd);
        }}
      }});
    }}
    const fkCols = new Set((t.foreignKeys || []).map((f) => f.fromColumn.toLowerCase()));
    const pill = item.change && item.change !== 'unchanged'
      ? '<span class="chg-pill ' + item.change + '">' + item.change + '</span>'
      : '';

    let colsHtml = '';
    (t.columns || []).forEach((c) => {{
      const cd = colDiffByName.get(c.name.toLowerCase());
      const cls = cd && cd.change !== 'unchanged' ? cd.change : '';
      const prefix = cls === 'added' ? '+ ' : (cls === 'modified' ? '~ ' : '');
      const tags =
        (c.primaryKey ? '<span class="key-tag key-pk">PK</span>' : '') +
        (fkCols.has(c.name.toLowerCase()) || c.references ? '<span class="key-tag key-fk">FK</span>' : '') +
        (c.unique && !c.primaryKey ? '<span class="key-tag key-uq">UQ</span>' : '');
      colsHtml +=
        '<div class="col-row ' + cls + '" data-table="' + esc(t.name) + '" data-column="' + esc(c.name) + '">' +
        '<div class="col-left">' + tags + '<span class="col-name">' + prefix + esc(c.name) + '</span></div>' +
        '<span class="col-type">' + esc(c.dataType) + (c.nullable ? '?' : '') + '</span>' +
        '</div>';
      if (cd && cd.change === 'modified' && cd.details && cd.details.length) {{
        colsHtml += '<div class="col-detail">' + esc(cd.details.join(' | ')) + '</div>';
      }}
    }});
    removedCols.forEach((cd) => {{
      const bc = cd.before;
      colsHtml +=
        '<div class="col-row removed" data-table="' + esc(t.name) + '" data-column="' + esc(bc.name) + '">' +
        '<div class="col-left"><span class="col-name">- ' + esc(bc.name) + '</span></div>' +
        '<span class="col-type">' + esc(bc.dataType) + '</span>' +
        '</div>';
    }});

    const idxHtml = t.indexes && t.indexes.length
      ? '<div class="idx-foot">Indexes: ' + esc(t.indexes.map((i) => i.columns.join('+')).join(', ')) + '</div>'
      : '';

    return (
      '<div class="table-head" data-table="' + esc(t.name) + '">' +
      '<span class="table-name">' + esc(t.name) + '</span>' + pill +
      '</div>' +
      '<div class="cols">' + colsHtml + '</div>' +
      idxHtml
    );
  }}

  function ensureLayout(items) {{
    const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(items.length))));
    items.forEach((item, idx) => {{
      const k = item.table.name.toLowerCase();
      if (!positions.has(k)) {{
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        positions.set(k, {{ x: 40 + col * 330, y: 40 + row * 280 }});
      }}
    }});
  }}

  function applyTransform() {{
    world.style.transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + scale + ')';
  }}

  function renderEdges(items) {{
    edgesSvg.innerHTML = '';
    const cardEls = new Map();
    world.querySelectorAll('.table-card').forEach((el) => {{
      cardEls.set(el.dataset.table.toLowerCase(), el);
    }});

    const connected = new Set();
    if (selectedTable) connected.add(selectedTable);

    items.forEach((item) => {{
      const fromKey = item.table.name.toLowerCase();
      const fromEl = cardEls.get(fromKey);
      if (!fromEl) return;
      const fromPos = positions.get(fromKey) || {{ x: 0, y: 0 }};
      const fromW = fromEl.offsetWidth || 270;
      const fromH = fromEl.offsetHeight || 140;

      (item.table.foreignKeys || []).forEach((fk) => {{
        const toKey = fk.toTable.toLowerCase();
        const toEl = cardEls.get(toKey);
        if (!toEl) return;
        const toPos = positions.get(toKey) || {{ x: 0, y: 0 }};
        const toW = toEl.offsetWidth || 270;
        const toH = toEl.offsetHeight || 140;

        const isRelSelected = selectedTable && (selectedTable === fromKey || selectedTable === toKey);
        if (isRelSelected) {{
          connected.add(fromKey);
          connected.add(toKey);
        }}

        const x1 = fromPos.x + (toPos.x >= fromPos.x ? fromW : 0);
        const y1 = fromPos.y + Math.min(fromH - 18, 52);
        const x2 = toPos.x + (toPos.x >= fromPos.x ? 0 : toW);
        const y2 = toPos.y + Math.min(toH - 18, 42);
        const dx = Math.max(50, Math.abs(x2 - x1) * 0.45);
        const c1x = toPos.x >= fromPos.x ? x1 + dx : x1 - dx;
        const c2x = toPos.x >= fromPos.x ? x2 - dx : x2 + dx;

        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', 'M ' + x1 + ' ' + y1 + ' C ' + c1x + ' ' + y1 + ', ' + c2x + ' ' + y2 + ', ' + x2 + ' ' + y2);
        let cls = 'edge-path';
        if (isRelSelected) cls += ' highlight';
        else if (item.change === 'added') cls += ' added';
        else if (item.change === 'removed') cls += ' removed';
        path.setAttribute('class', cls);
        edgesSvg.appendChild(path);

        const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        label.setAttribute('x', String((x1 + x2) / 2));
        label.setAttribute('y', String((y1 + y2) / 2 - 5));
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('class', 'edge-label');
        label.textContent = fk.cardinality || '1:N';
        edgesSvg.appendChild(label);
      }});
    }});

    world.querySelectorAll('.table-card').forEach((el) => {{
      const k = el.dataset.table.toLowerCase();
      el.classList.toggle('selected', selectedTable === k);
      el.classList.toggle('dim', Boolean(selectedTable && !connected.has(k)));
    }});
  }}

  function render() {{
    viewSeg.querySelectorAll('button').forEach((b) => {{
      b.classList.toggle('active', Number(b.dataset.variant) === activeView);
    }});
    const view = VIEWS.find((v) => v.id === activeView) || VIEWS[0];

    if (view.key === 'split' && HAS_DIFF) {{
      viewport.style.display = 'none';
      splitView.style.display = 'grid';
      const beforeItems = getDisplayTables('before').filter(matchesFilter);
      const afterItems = getDisplayTables('after').filter(matchesFilter);
      splitView.innerHTML =
        '<div class="split-pane"><div class="split-heading">Before (' + esc(PAYLOAD.before.name) + ')</div><div class="split-grid">' +
        beforeItems.map((it) => '<div class="table-card" data-table="' + esc(it.table.name) + '">' + buildTableCardHtml(it) + '</div>').join('') +
        '</div></div>' +
        '<div class="split-pane"><div class="split-heading">After (' + esc(PAYLOAD.after.name) + ')</div><div class="split-grid">' +
        afterItems.map((it) => '<div class="table-card" data-table="' + esc(it.table.name) + '">' + buildTableCardHtml(it) + '</div>').join('') +
        '</div></div>';
      return;
    }}

    splitView.style.display = 'none';
    viewport.style.display = 'block';
    const items = getDisplayTables(view.key).filter(matchesFilter);
    ensureLayout(items);

    world.querySelectorAll('.table-card, .empty').forEach((el) => el.remove());
    if (items.length === 0) {{
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'No tables match the current filter.';
      world.appendChild(empty);
      edgesSvg.innerHTML = '';
      return;
    }}

    items.forEach((item) => {{
      const k = item.table.name.toLowerCase();
      const pos = positions.get(k) || {{ x: 40, y: 40 }};
      const card = document.createElement('div');
      card.className = 'table-card' + (item.change && item.change !== 'unchanged' ? ' chg-' + item.change : '');
      card.dataset.table = item.table.name;
      card.style.left = pos.x + 'px';
      card.style.top = pos.y + 'px';
      card.innerHTML = buildTableCardHtml(item);

      card.addEventListener('click', (e) => {{
        e.stopPropagation();
        selectedTable = selectedTable === k ? null : k;
        renderEdges(items);
      }});

      const head = card.querySelector('.table-head');
      head.addEventListener('pointerdown', (e) => {{
        e.stopPropagation();
        const startX = e.clientX;
        const startY = e.clientY;
        const orig = positions.get(k) || {{ x: 40, y: 40 }};
        const onMove = (ev) => {{
          const nx = orig.x + (ev.clientX - startX) / scale;
          const ny = orig.y + (ev.clientY - startY) / scale;
          positions.set(k, {{ x: nx, y: ny }});
          card.style.left = nx + 'px';
          card.style.top = ny + 'px';
          renderEdges(items);
        }};
        const onUp = () => {{
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        }};
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      }});

      world.appendChild(card);
    }});

    applyTransform();
    requestAnimationFrame(() => renderEdges(items));
  }}

  function fitToView() {{
    const cards = Array.from(world.querySelectorAll('.table-card'));
    if (cards.length === 0) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    cards.forEach((c) => {{
      const k = c.dataset.table.toLowerCase();
      const p = positions.get(k) || {{ x: 0, y: 0 }};
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + (c.offsetWidth || 270));
      maxY = Math.max(maxY, p.y + (c.offsetHeight || 180));
    }});
    const vw = viewport.clientWidth || 900;
    const vh = viewport.clientHeight || 600;
    const bw = Math.max(1, maxX - minX + 80);
    const bh = Math.max(1, maxY - minY + 80);
    scale = Math.max(0.35, Math.min(1.15, Math.min(vw / bw, vh / bh)));
    panX = (vw - (maxX - minX) * scale) / 2 - minX * scale;
    panY = (vh - (maxY - minY) * scale) / 2 - minY * scale;
    applyTransform();
  }}

  function setView(id, notify) {{
    if (!VIEWS.some((v) => v.id === id)) return;
    activeView = id;
    render();
    if (notify) {{
      try {{ window.parent.postMessage({{ type: 'harpia:variant-changed', variant: id }}, '*'); }} catch (_) {{}}
    }}
  }}

  viewport.addEventListener('pointerdown', (e) => {{
    if (e.target.closest('.table-card')) return;
    selectedTable = null;
    viewport.classList.add('panning');
    const sx = e.clientX - panX;
    const sy = e.clientY - panY;
    const onMove = (ev) => {{ panX = ev.clientX - sx; panY = ev.clientY - sy; applyTransform(); }};
    const onUp = () => {{
      viewport.classList.remove('panning');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    }};
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }});

  viewport.addEventListener('wheel', (e) => {{
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.09 : 0.92;
    scale = Math.max(0.3, Math.min(2.2, scale * factor));
    applyTransform();
  }}, {{ passive: false }});

  searchInput.addEventListener('input', (e) => {{ searchQuery = e.target.value.trim(); render(); }});
  changedOnlyBtn.addEventListener('click', () => {{
    changedOnly = !changedOnly;
    changedOnlyBtn.classList.toggle('active', changedOnly);
    render();
  }});
  document.getElementById('zoomInBtn').addEventListener('click', () => {{ scale = Math.min(2.2, scale * 1.15); applyTransform(); }});
  document.getElementById('zoomOutBtn').addEventListener('click', () => {{ scale = Math.max(0.3, scale * 0.85); applyTransform(); }});
  document.getElementById('fitBtn').addEventListener('click', fitToView);
  drawerBtn.addEventListener('click', () => {{
    drawer.classList.toggle('hidden');
    drawerBtn.classList.toggle('active', !drawer.classList.contains('hidden'));
  }});
  document.getElementById('copySqlBtn').addEventListener('click', () => {{
    const pre = document.getElementById('sqlPreview');
    if (pre && navigator.clipboard) navigator.clipboard.writeText(pre.textContent || '');
  }});

  window.addEventListener('keydown', (e) => {{
    if (e.target && ['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
    if (e.key >= '1' && e.key <= '4') setView(Number(e.key), true);
  }});

  window.addEventListener('message', (ev) => {{
    const data = ev && ev.data;
    if (!data || typeof data !== 'object') return;
    if ((data.type === 'harpia:set-variant' || data.type === 'harpia:select-variant') && typeof data.variant === 'number') {{
      setView(data.variant, false);
    }}
    if (data.type === 'harpia:inspect-rect') {{
      let selector = 'db-canvas';
      let text = PAYLOAD.title;
      try {{
        const rx = typeof data.xRatio === 'number' ? data.xRatio : (typeof data.x === 'number' ? data.x : 0);
        const ry = typeof data.yRatio === 'number' ? data.yRatio : (typeof data.y === 'number' ? data.y : 0);
        const px = Math.round(rx * window.innerWidth);
        const py = Math.round(ry * window.innerHeight);
        const el = document.elementFromPoint(px, py);
        const colRow = el && el.closest ? el.closest('[data-column]') : null;
        const tableEl = el && el.closest ? el.closest('[data-table]') : null;
        if (colRow) {{
          const t = colRow.getAttribute('data-table');
          const c = colRow.getAttribute('data-column');
          selector = 'table:' + t + '.' + c;
          text = t + '.' + c + ' (' + (colRow.innerText || '').trim().replace(/\s+/g, ' ') + ')';
        }} else if (tableEl) {{
          const t = tableEl.getAttribute('data-table');
          selector = 'table:' + t;
          text = 'Table ' + t;
        }}
      }} catch (_) {{}}
      try {{
        const reqId = data.reqId || data.requestId || '';
        window.parent.postMessage({{
          type: 'harpia:inspect-result',
          bridgeToken: window.__HARPIA_BRIDGE_TOKEN__ || data.token || '',
          reqId: reqId,
          requestId: reqId,
          token: data.token,
          domSelector: selector,
          selector: selector,
          elementText: text,
          text: text,
          detectedVariant: activeView,
          variant: activeView
        }}, '*');
      }} catch (_) {{}}
    }}
  }});

  buildDrawer();
  render();
  setTimeout(fitToView, 60);
}})();
</script>
</body>
</html>
"##
    );

    let written_out_path = if let Some(out) = params.out_path.as_deref() {
        let resolved = crate::ui_studio::write_confined_studio_artifact(allowed_roots, out, &html)?;
        Some(resolved.display().to_string())
    } else {
        None
    };

    let relation_count = u32::try_from(
        after_schema
            .tables
            .iter()
            .map(|t| t.foreign_keys.len())
            .sum::<usize>(),
    )
    .unwrap_or(u32::MAX);

    Ok(DbDiagramResult {
        title: params.title.clone(),
        mode: mode.to_owned(),
        table_count: u32::try_from(after_schema.tables.len()).unwrap_or(u32::MAX),
        relation_count,
        schema: after_schema,
        before_schema,
        diff,
        html,
        out_path: written_out_path,
        shared_message_id: None,
        shared_decision_id: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn introspects_sql_typeorm_and_prisma_schemas() {
        let temp = std::env::temp_dir().join(format!("harpia-db-{}", uuid::Uuid::new_v4()));
        assert!(fs::create_dir_all(&temp).is_ok());

        let sql = r#"
CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  name varchar(255) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE invoices (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  amount_cents integer NOT NULL,
  paid_at timestamptz
);
CREATE INDEX idx_invoices_org ON invoices (org_id);
"#;
        let entity = r#"
@Entity('audit_events')
export class AuditEventEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', nullable: false })
  action: string;

  @ManyToOne(() => OrganizationEntity, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'org_id' })
  organization: OrganizationEntity;
}
"#;
        assert!(fs::write(temp.join("001_init.sql"), sql).is_ok());
        assert!(fs::write(temp.join("audit-event.entity.ts"), entity).is_ok());

        let schema = introspect_db_schema(
            &temp,
            &DbIntrospectParams {
                format: Some(DbSourceFormat::Auto),
                ..DbIntrospectParams::default()
            },
        );
        assert!(schema.is_ok());
        if let Ok(schema) = schema {
            assert_eq!(schema.tables.len(), 3);
            let invoices = schema.tables.iter().find(|t| t.name == "invoices");
            assert!(invoices.is_some());
            if let Some(inv) = invoices {
                assert_eq!(inv.columns.len(), 4);
                assert_eq!(inv.foreign_keys.len(), 1);
                assert_eq!(inv.foreign_keys[0].to_table, "organizations");
                assert_eq!(inv.indexes.len(), 1);
            }
            let audit = schema.tables.iter().find(|t| t.name == "audit_events");
            assert!(audit.is_some());
            if let Some(audit) = audit {
                assert!(audit.columns.iter().any(|c| c.name == "org_id"));
                assert_eq!(audit.foreign_keys.len(), 1);
            }
        }

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn diffs_before_after_flags_risks_and_renders_interactive_html() {
        let before = DbSchemaSpec {
            name: "Production v1".to_owned(),
            dialect: "postgresql".to_owned(),
            source_format: "sql".to_owned(),
            tables: vec![DbTableSpec {
                name: "invoices".to_owned(),
                schema: None,
                source_file: None,
                description: None,
                columns: vec![
                    DbColumnSpec {
                        name: "id".to_owned(),
                        data_type: "uuid".to_owned(),
                        nullable: false,
                        primary_key: true,
                        unique: true,
                        default_value: None,
                        references: None,
                        comment: None,
                    },
                    DbColumnSpec {
                        name: "legacy_note".to_owned(),
                        data_type: "text".to_owned(),
                        nullable: true,
                        primary_key: false,
                        unique: false,
                        default_value: None,
                        references: None,
                        comment: None,
                    },
                ],
                foreign_keys: Vec::new(),
                indexes: Vec::new(),
            }],
            warnings: Vec::new(),
        };

        let after = DbSchemaSpec {
            name: "Proposed v2".to_owned(),
            dialect: "postgresql".to_owned(),
            source_format: "sql".to_owned(),
            tables: vec![
                DbTableSpec {
                    name: "invoices".to_owned(),
                    schema: None,
                    source_file: None,
                    description: None,
                    columns: vec![
                        DbColumnSpec {
                            name: "id".to_owned(),
                            data_type: "uuid".to_owned(),
                            nullable: false,
                            primary_key: true,
                            unique: true,
                            default_value: None,
                            references: None,
                            comment: None,
                        },
                        DbColumnSpec {
                            name: "status".to_owned(),
                            data_type: "varchar(32)".to_owned(),
                            nullable: false,
                            primary_key: false,
                            unique: false,
                            default_value: None,
                            references: None,
                            comment: None,
                        },
                    ],
                    foreign_keys: vec![DbForeignKeySpec {
                        name: None,
                        from_column: "org_id".to_owned(),
                        to_table: "organizations".to_owned(),
                        to_column: "id".to_owned(),
                        on_delete: Some("CASCADE".to_owned()),
                        cardinality: "1:N".to_owned(),
                    }],
                    indexes: Vec::new(),
                },
                DbTableSpec {
                    name: "organizations".to_owned(),
                    schema: None,
                    source_file: None,
                    description: None,
                    columns: vec![DbColumnSpec {
                        name: "id".to_owned(),
                        data_type: "uuid".to_owned(),
                        nullable: false,
                        primary_key: true,
                        unique: true,
                        default_value: None,
                        references: None,
                        comment: None,
                    }],
                    foreign_keys: Vec::new(),
                    indexes: Vec::new(),
                },
            ],
            warnings: Vec::new(),
        };

        let diff = diff_db_schemas(&before, &after);
        assert_eq!(diff.added_tables, 1);
        assert_eq!(diff.modified_tables, 1);
        assert!(diff.risks.iter().any(|r| r.code == "DROP_COLUMN"));
        assert!(diff.risks.iter().any(|r| r.code == "NOT_NULL_NO_DEFAULT"));
        assert!(diff.risks.iter().any(|r| r.code == "UNINDEXED_FK"));
        assert!(
            diff.migration_sql_preview
                .contains("CREATE TABLE \"organizations\"")
        );

        let rendered = render_db_diagram(
            Path::new("."),
            &DbDiagramRenderParams {
                title: "Billing Schema Upgrade".to_owned(),
                before_schema: Some(before),
                after_schema: Some(after),
                ..DbDiagramRenderParams::default()
            },
        );
        assert!(rendered.is_ok());
        if let Ok(res) = rendered {
            assert_eq!(res.mode, "diff");
            assert_eq!(res.table_count, 2);
            assert!(res.html.contains("data-harpia-artifact=\"db-diagram\""));
            assert!(res.html.contains("harpia:inspect-rect"));
            assert!(res.html.contains("Diff Overlay"));
        }
    }

    #[test]
    fn git_batch_introspection_reads_many_schema_files_in_one_process() {
        let dir =
            std::env::temp_dir().join(format!("harpia-db-git-batch-{}", uuid::Uuid::new_v4()));
        let sql_dir = dir.join("migrations");
        assert!(fs::create_dir_all(&sql_dir).is_ok());

        for i in 0..15 {
            let file = sql_dir.join(format!("00{i:02}_table_{i}.sql"));
            let ddl = format!(
                "CREATE TABLE service_table_{i} (\n  id uuid PRIMARY KEY,\n  org_id uuid NOT NULL\n);\n"
            );
            assert!(fs::write(&file, ddl).is_ok());
        }

        let run_git = |args: &[&str]| {
            let out = Command::new("git").args(args).current_dir(&dir).output();
            assert!(out.as_ref().is_ok_and(|o| o.status.success()));
        };
        run_git(&["init"]);
        run_git(&["config", "user.email", "test@harpia.local"]);
        run_git(&["config", "user.name", "Harpia Test"]);
        run_git(&["add", "."]);
        run_git(&["commit", "-m", "add 15 schema files"]);

        let spec = introspect_db_schema(
            &dir,
            &DbIntrospectParams {
                git_ref: Some("HEAD".to_owned()),
                ..DbIntrospectParams::default()
            },
        );
        assert!(spec.is_ok());
        if let Ok(parsed) = spec {
            assert_eq!(parsed.tables.len(), 15);
            assert!(parsed.tables.iter().any(|t| t.name == "service_table_0"));
            assert!(parsed.tables.iter().any(|t| t.name == "service_table_14"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn render_db_diagram_confines_out_path_and_blocks_protected_files() {
        let base = std::env::temp_dir().join(format!(
            "harpia-db-out-guard-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let ws = base.join("ws");
        let outside = base.join("outside");
        assert!(fs::create_dir_all(&ws).is_ok());
        assert!(fs::create_dir_all(&outside).is_ok());

        let schema = DbSchemaSpec {
            name: "Test".to_owned(),
            dialect: "postgresql".to_owned(),
            source_format: "json".to_owned(),
            tables: vec![DbTableSpec {
                name: "users".to_owned(),
                schema: None,
                source_file: None,
                description: None,
                columns: vec![DbColumnSpec {
                    name: "id".to_owned(),
                    data_type: "uuid".to_owned(),
                    nullable: false,
                    primary_key: true,
                    unique: true,
                    default_value: None,
                    references: None,
                    comment: None,
                }],
                foreign_keys: Vec::new(),
                indexes: Vec::new(),
            }],
            warnings: Vec::new(),
        };

        // Valid write inside root succeeds.
        let ok = render_db_diagram(
            &ws,
            &DbDiagramRenderParams {
                title: "ERD".to_owned(),
                schema: Some(schema.clone()),
                out_path: Some("diagrams/erd.html".to_owned()),
                ..DbDiagramRenderParams::default()
            },
        );
        assert!(
            ok.is_ok(),
            "expected in-root db diagram write to succeed: {ok:?}"
        );
        assert!(ws.join("diagrams/erd.html").is_file());

        // Escape outside root MUST fail closed.
        let escaped = render_db_diagram(
            &ws,
            &DbDiagramRenderParams {
                title: "ERD".to_owned(),
                schema: Some(schema.clone()),
                out_path: Some("../outside/pwn.html".to_owned()),
                ..DbDiagramRenderParams::default()
            },
        );
        assert!(escaped.is_err());
        assert!(!outside.join("pwn.html").exists());

        // Protected paths MUST fail closed.
        for protected in [
            ".env",
            ".harpia/policy.json",
            ".claude/hooks/hook.sh",
            ".git/hooks/pre-commit",
        ] {
            let blocked = render_db_diagram(
                &ws,
                &DbDiagramRenderParams {
                    title: "ERD".to_owned(),
                    schema: Some(schema.clone()),
                    out_path: Some(protected.to_owned()),
                    ..DbDiagramRenderParams::default()
                },
            );
            assert!(
                blocked.is_err(),
                "expected protected db diagram outPath '{protected}' to fail closed"
            );
            assert!(!ws.join(protected).exists());
        }

        let _ = fs::remove_dir_all(&base);
    }
}
