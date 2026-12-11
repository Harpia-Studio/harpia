use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{
    ProjectKind, ProjectRecord, WorkspaceKind, WorkspaceMemberRecord, WorkspaceRecord,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use thiserror::Error;

pub const SCHEMA_VERSION: i32 = 2;
pub const MIN_DELETED_RETENTION: usize = 10;
pub const DEFAULT_DELETED_RETENTION: usize = 50;
pub const MAX_DELETED_RETENTION: usize = 100;

pub fn clamp_deleted_retention(max_keep: usize) -> usize {
    max_keep.clamp(MIN_DELETED_RETENTION, MAX_DELETED_RETENTION)
}

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("failed to create storage directory '{0}': {1}")]
    CreateDir(PathBuf, #[source] std::io::Error),
    #[error("database schema version {found} is newer than supported version {supported}")]
    FutureSchema { found: i32, supported: i32 },
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("storage lock poisoned")]
    LockPoisoned,
    #[error("record not found: {0}")]
    NotFound(String),
    #[error(
        "optimistic concurrency conflict on '{id}': expected updated_at_ms={expected}, found {actual}"
    )]
    CasConflict {
        id: String,
        expected: u64,
        actual: u64,
    },
    #[error("backup/quarantine I/O failed for '{path}': {source}")]
    BackupIo {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("sqlite database is corrupt: {0}")]
    CorruptDb(String),
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[derive(Debug)]
pub(crate) enum SecondarySqliteError {
    FutureSchema(u32),
    Sqlite(rusqlite::Error),
}

enum SecondaryOpenAttemptError {
    FutureSchema(u32),
    Corrupt(String),
    Sqlite(rusqlite::Error),
}

fn is_sqlite_corruption(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

fn quarantine_secondary_sqlite(db_path: &Path) -> std::io::Result<PathBuf> {
    let ts = now_ms();
    let mut dest_os = db_path.as_os_str().to_os_string();
    dest_os.push(format!(".corrupt-{ts}"));
    let mut dest = PathBuf::from(dest_os);
    if dest.exists() {
        let mut alt = db_path.as_os_str().to_os_string();
        alt.push(format!(".corrupt-{ts}-{}", uuid::Uuid::new_v4().simple()));
        dest = PathBuf::from(alt);
    }
    fs::rename(db_path, &dest)?;
    for suffix in ["-wal", "-shm"] {
        let mut sidecar_os = db_path.as_os_str().to_os_string();
        sidecar_os.push(suffix);
        let sidecar = PathBuf::from(sidecar_os);
        if sidecar.exists() {
            let mut q_sidecar_os = dest.as_os_str().to_os_string();
            q_sidecar_os.push(suffix);
            let _ = fs::rename(&sidecar, PathBuf::from(q_sidecar_os));
        }
    }
    Ok(dest)
}

fn try_open_secondary_sqlite(
    path: &Path,
    max_schema_version: u32,
) -> Result<(Connection, u32), SecondaryOpenAttemptError> {
    let existed = path.exists();
    let map_err = |err: rusqlite::Error| {
        if is_sqlite_corruption(&err) {
            SecondaryOpenAttemptError::Corrupt(err.to_string())
        } else {
            SecondaryOpenAttemptError::Sqlite(err)
        }
    };

    // Always open read-write so unclean WAL files recover instead of failing with
    // SQLITE_READONLY_RECOVERY on a read-only preflight handle.
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE;
    let conn = Connection::open_with_flags(path, flags).map_err(map_err)?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(map_err)?;

    let uv_raw: i32 = conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .map_err(map_err)?;
    let uv = u32::try_from(uv_raw).unwrap_or(0);
    if uv > max_schema_version {
        return Err(SecondaryOpenAttemptError::FutureSchema(uv));
    }

    if existed {
        let check: String = conn
            .query_row("PRAGMA quick_check(1);", [], |r| r.get(0))
            .map_err(map_err)?;
        if !check.eq_ignore_ascii_case("ok") {
            return Err(SecondaryOpenAttemptError::Corrupt(check));
        }
    }

    conn.execute_batch(
        "
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        ",
    )
    .map_err(map_err)?;

    Ok((conn, uv))
}

/// Opens a secondary SQLite store read-write with WAL recovery, busy timeout, schema version
/// guard (evaluated before enabling WAL), and atomic quarantine + recreation on corruption.
pub(crate) fn open_secondary_sqlite_checked(
    path: &Path,
    max_schema_version: u32,
) -> Result<(Connection, u32), SecondarySqliteError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        let _ = fs::create_dir_all(parent);
    }

    match try_open_secondary_sqlite(path, max_schema_version) {
        Ok(pair) => Ok(pair),
        Err(SecondaryOpenAttemptError::FutureSchema(v)) => {
            Err(SecondarySqliteError::FutureSchema(v))
        }
        Err(SecondaryOpenAttemptError::Sqlite(err)) => Err(SecondarySqliteError::Sqlite(err)),
        Err(SecondaryOpenAttemptError::Corrupt(_)) if path.exists() => {
            quarantine_secondary_sqlite(path).map_err(|io_err| {
                SecondarySqliteError::Sqlite(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_IOERR),
                    Some(format!(
                        "failed to quarantine corrupt sqlite db '{}': {io_err}",
                        path.display()
                    )),
                ))
            })?;
            match try_open_secondary_sqlite(path, max_schema_version) {
                Ok(pair) => Ok(pair),
                Err(SecondaryOpenAttemptError::FutureSchema(v)) => {
                    Err(SecondarySqliteError::FutureSchema(v))
                }
                Err(SecondaryOpenAttemptError::Sqlite(err)) => {
                    Err(SecondarySqliteError::Sqlite(err))
                }
                Err(SecondaryOpenAttemptError::Corrupt(msg)) => Err(SecondarySqliteError::Sqlite(
                    rusqlite::Error::SqliteFailure(
                        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
                        Some(msg),
                    ),
                )),
            }
        }
        Err(SecondaryOpenAttemptError::Corrupt(msg)) => Err(SecondarySqliteError::Sqlite(
            rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
                Some(msg),
            ),
        )),
    }
}

/// Opens a secondary SQLite store with safe WAL recovery, 5s busy timeout, and corrupt-DB
/// quarantine + clean recreation.
#[allow(dead_code)]
pub(crate) fn open_secondary_sqlite(path: &Path) -> rusqlite::Result<Connection> {
    open_secondary_sqlite_checked(path, u32::MAX)
        .map(|(conn, _)| conn)
        .map_err(|err| match err {
            SecondarySqliteError::Sqlite(e) => e,
            SecondarySqliteError::FutureSchema(v) => rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_ERROR),
                Some(format!("unsupported future schema version: {v}")),
            ),
        })
}

fn project_kind_to_str(kind: ProjectKind) -> &'static str {
    match kind {
        ProjectKind::Git => "git",
        ProjectKind::Folder => "folder",
    }
}

fn project_kind_from_str(s: &str) -> ProjectKind {
    match s {
        "git" => ProjectKind::Git,
        _ => ProjectKind::Folder,
    }
}

fn workspace_kind_to_str(kind: WorkspaceKind) -> &'static str {
    match kind {
        WorkspaceKind::Worktree => "worktree",
        WorkspaceKind::Folder => "folder",
        WorkspaceKind::TaskFolder => "task_folder",
    }
}

fn workspace_kind_from_str(s: &str) -> WorkspaceKind {
    match s {
        "worktree" => WorkspaceKind::Worktree,
        "task_folder" => WorkspaceKind::TaskFolder,
        _ => WorkspaceKind::Folder,
    }
}

#[derive(Debug, Default)]
pub struct ProjectMetadataPatch {
    pub name: Option<String>,
    pub kind: Option<ProjectKind>,
    pub hidden: Option<bool>,
    pub icon: Option<Option<String>>,
    pub group_name: Option<Option<String>>,
}

#[derive(Debug, Default)]
pub struct WorkspaceMetadataPatch {
    pub display_name: Option<Option<String>>,
    pub display_name_pinned: Option<bool>,
    pub emoji: Option<Option<String>>,
    pub is_pinned: Option<bool>,
    pub sort_order: Option<i64>,
    pub expected_updated_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingRemovalRow {
    pub id: String,
    pub workspace_id: Option<String>,
    pub original_path: String,
    pub trash_path: String,
    pub dev_ino: Option<String>,
    pub created_at_ms: u64,
}

pub struct ProfileStorage {
    conn: Mutex<Connection>,
    db_path: PathBuf,
    quarantined_from: Option<PathBuf>,
}

impl ProfileStorage {
    pub fn open(instance_dir: &Path) -> Result<Self, StorageError> {
        fs::create_dir_all(instance_dir)
            .map_err(|err| StorageError::CreateDir(instance_dir.to_path_buf(), err))?;
        let db_path = instance_dir.join("harpia-state.sqlite");

        let mut quarantined_from = None;
        let (conn, version) = match Self::open_and_validate_conn(&db_path) {
            Ok(pair) => pair,
            Err(StorageError::CorruptDb(_)) if db_path.exists() => {
                // Only quarantine on confirmed SQLite corruption (never on BUSY/LOCKED/PERM/IOERR).
                let q = Self::quarantine_corrupt_db(instance_dir, &db_path)?;
                quarantined_from = Some(q);
                Self::open_and_validate_conn(&db_path)?
            }
            Err(err) => return Err(err),
        };

        if version > 0 && version < SCHEMA_VERSION && db_path.exists() {
            // Flush any pending WAL frames into the main DB file before creating the pre-migration backup.
            let (busy, _, _): (i64, i64, i64) =
                conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?;
            if busy != 0 {
                return Err(StorageError::Sqlite(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                    Some("WAL checkpoint busy before pre-migration backup".to_owned()),
                )));
            }
            Self::create_pre_migration_backup(instance_dir, &db_path, version)?;
        }

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA journal_size_limit = 8388608;
            PRAGMA auto_vacuum = INCREMENTAL;
            PRAGMA foreign_keys = ON;
            ",
        )?;

        if version < SCHEMA_VERSION {
            Self::migrate(&conn)?;
        }

        Ok(Self {
            conn: Mutex::new(conn),
            db_path,
            quarantined_from,
        })
    }

    fn is_sqlite_corruption(err: &rusqlite::Error) -> bool {
        matches!(
            err.sqlite_error_code(),
            Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
        )
    }

    fn open_and_validate_conn(db_path: &Path) -> Result<(Connection, i32), StorageError> {
        let existed_before_open = db_path.exists();
        let conn = Connection::open(db_path).map_err(|err| {
            if Self::is_sqlite_corruption(&err) {
                StorageError::CorruptDb(err.to_string())
            } else {
                StorageError::Sqlite(err)
            }
        })?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // Validate user_version and quick integrity check BEFORE enabling WAL.
        let version: i32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|err| {
                if Self::is_sqlite_corruption(&err) {
                    StorageError::CorruptDb(err.to_string())
                } else {
                    StorageError::Sqlite(err)
                }
            })?;
        if version > SCHEMA_VERSION {
            return Err(StorageError::FutureSchema {
                found: version,
                supported: SCHEMA_VERSION,
            });
        }
        if existed_before_open {
            let integrity: String = conn
                .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
                .map_err(|err| {
                    if Self::is_sqlite_corruption(&err) {
                        StorageError::CorruptDb(err.to_string())
                    } else {
                        StorageError::Sqlite(err)
                    }
                })?;
            if !integrity.eq_ignore_ascii_case("ok") {
                return Err(StorageError::CorruptDb(integrity));
            }
        }
        Ok((conn, version))
    }

    fn create_pre_migration_backup(
        instance_dir: &Path,
        db_path: &Path,
        from_version: i32,
    ) -> Result<PathBuf, StorageError> {
        let backups_dir = instance_dir.join("backups");
        fs::create_dir_all(&backups_dir).map_err(|source| StorageError::BackupIo {
            path: backups_dir.clone(),
            source,
        })?;
        let dest = backups_dir.join(format!(
            "harpia-state.pre-v{from_version}-{}.sqlite.bak",
            now_ms()
        ));
        fs::copy(db_path, &dest).map_err(|source| StorageError::BackupIo {
            path: dest.clone(),
            source,
        })?;
        Ok(dest)
    }

    fn quarantine_corrupt_db(instance_dir: &Path, db_path: &Path) -> Result<PathBuf, StorageError> {
        let q_dir = instance_dir.join("quarantine");
        fs::create_dir_all(&q_dir).map_err(|source| StorageError::BackupIo {
            path: q_dir.clone(),
            source,
        })?;
        let ts = now_ms();
        let dest = q_dir.join(format!("harpia-state.corrupt-{ts}.sqlite"));
        fs::rename(db_path, &dest).map_err(|source| StorageError::BackupIo {
            path: dest.clone(),
            source,
        })?;
        // Move companion WAL/SHM sidecars if present.
        for suffix in ["-wal", "-shm"] {
            let mut sidecar = db_path.as_os_str().to_os_string();
            sidecar.push(suffix);
            let sidecar_path = PathBuf::from(sidecar);
            if sidecar_path.exists() {
                let q_sidecar = q_dir.join(format!("harpia-state.corrupt-{ts}.sqlite{suffix}"));
                let _ = fs::rename(&sidecar_path, &q_sidecar);
            }
        }
        Ok(dest)
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn quarantined_from(&self) -> Option<&Path> {
        self.quarantined_from.as_deref()
    }

    /// Runs a non-blocking `PRAGMA wal_checkpoint(PASSIVE)` on a dedicated off-thread connection.
    pub fn spawn_passive_wal_checkpoint(
        &self,
    ) -> std::thread::JoinHandle<Result<(i64, i64, i64), String>> {
        let path = self.db_path.clone();
        std::thread::spawn(move || {
            let conn = Connection::open(&path).map_err(|e| e.to_string())?;
            conn.busy_timeout(Duration::from_secs(2))
                .map_err(|e| e.to_string())?;
            conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| e.to_string())
        })
    }

    fn migrate(conn: &Connection) -> Result<(), StorageError> {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<(), StorageError> {
            let mut current: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            if current > SCHEMA_VERSION {
                return Err(StorageError::FutureSchema {
                    found: current,
                    supported: SCHEMA_VERSION,
                });
            }
            if current < 1 {
                conn.execute_batch(
                    "
                    CREATE TABLE IF NOT EXISTS projects (
                        id TEXT PRIMARY KEY NOT NULL,
                        name TEXT NOT NULL,
                        root_path TEXT NOT NULL UNIQUE,
                        kind TEXT NOT NULL,
                        hidden INTEGER NOT NULL DEFAULT 0,
                        icon TEXT,
                        created_at_ms INTEGER NOT NULL,
                        updated_at_ms INTEGER NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS workspaces (
                        id TEXT PRIMARY KEY NOT NULL,
                        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                        parent_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
                        name TEXT NOT NULL,
                        display_name TEXT,
                        display_name_pinned INTEGER NOT NULL DEFAULT 0,
                        path TEXT NOT NULL UNIQUE,
                        branch TEXT,
                        base_ref TEXT,
                        kind TEXT NOT NULL,
                        emoji TEXT,
                        is_pinned INTEGER NOT NULL DEFAULT 0,
                        is_sleeping INTEGER NOT NULL DEFAULT 0,
                        sort_order INTEGER NOT NULL DEFAULT 0,
                        is_archived INTEGER NOT NULL DEFAULT 0,
                        deleted_at_ms INTEGER,
                        created_at_ms INTEGER NOT NULL,
                        updated_at_ms INTEGER NOT NULL
                    );

                    CREATE INDEX IF NOT EXISTS idx_workspaces_project
                        ON workspaces(project_id, is_archived, sort_order);

                    CREATE TABLE IF NOT EXISTS settings (
                        key TEXT PRIMARY KEY NOT NULL,
                        value_json TEXT NOT NULL,
                        updated_at_ms INTEGER NOT NULL
                    );

                    PRAGMA user_version = 1;
                    ",
                )?;
                current = 1;
            }
            if current < 2 {
                // Add group_name to projects if missing (safe on v1->v2 upgrade).
                let has_group: bool = conn
                    .prepare("PRAGMA table_info(projects)")?
                    .query_map([], |row| row.get::<_, String>(1))?
                    .filter_map(Result::ok)
                    .any(|col| col == "group_name");
                if !has_group {
                    conn.execute_batch("ALTER TABLE projects ADD COLUMN group_name TEXT;")?;
                }

                conn.execute_batch(
                    "
                    CREATE TABLE IF NOT EXISTS workspace_members (
                        id TEXT PRIMARY KEY NOT NULL,
                        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                        member_name TEXT NOT NULL,
                        source_repo_path TEXT NOT NULL,
                        member_path TEXT NOT NULL UNIQUE,
                        link_kind TEXT NOT NULL,
                        branch TEXT,
                        created_at_ms INTEGER NOT NULL
                    );

                    CREATE INDEX IF NOT EXISTS idx_workspace_members_ws
                        ON workspace_members(workspace_id);

                    CREATE TABLE IF NOT EXISTS retired_names (
                        name TEXT PRIMARY KEY NOT NULL,
                        retired_at_ms INTEGER NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS pending_removals (
                        id TEXT PRIMARY KEY NOT NULL,
                        workspace_id TEXT,
                        original_path TEXT NOT NULL,
                        trash_path TEXT NOT NULL,
                        dev_ino TEXT,
                        created_at_ms INTEGER NOT NULL
                    );

                    PRAGMA user_version = 2;
                    ",
                )?;
            }
            Ok(())
        })();

        match res {
            Ok(()) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(())
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    fn map_project_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRecord> {
        let kind_str: String = row.get(3)?;
        let hidden_int: i64 = row.get(4)?;
        let created: i64 = row.get(7)?;
        let updated: i64 = row.get(8)?;
        Ok(ProjectRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            root_path: row.get(2)?,
            kind: project_kind_from_str(&kind_str),
            hidden: hidden_int != 0,
            icon: row.get(5)?,
            group_name: row.get(6)?,
            created_at_ms: created.cast_unsigned(),
            updated_at_ms: updated.cast_unsigned(),
        })
    }

    /// Atomically inserts or updates a project by `root_path` and ensures its root workspace
    /// exists in the same transaction, returning the canonical persisted `ProjectRecord`.
    pub fn upsert_project_with_root_workspace(
        &self,
        project: &ProjectRecord,
        root_ws: &WorkspaceRecord,
    ) -> Result<ProjectRecord, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<ProjectRecord, StorageError> {
            let persisted = conn.query_row(
                "
                INSERT INTO projects (id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                ON CONFLICT(root_path) DO UPDATE SET
                    name = excluded.name,
                    kind = excluded.kind,
                    hidden = excluded.hidden,
                    icon = excluded.icon,
                    group_name = excluded.group_name,
                    updated_at_ms = excluded.updated_at_ms
                RETURNING id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms
                ",
                params![
                    project.id,
                    project.name,
                    project.root_path,
                    project_kind_to_str(project.kind),
                    i64::from(project.hidden),
                    project.icon,
                    project.group_name,
                    project.created_at_ms.cast_signed(),
                    project.updated_at_ms.cast_signed(),
                ],
                Self::map_project_row,
            )?;

            conn.execute(
                "
                INSERT OR IGNORE INTO workspaces (
                    id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                ",
                params![
                    root_ws.id,
                    persisted.id,
                    root_ws.parent_workspace_id,
                    root_ws.name,
                    root_ws.display_name,
                    i64::from(root_ws.display_name_pinned),
                    root_ws.path,
                    root_ws.branch,
                    root_ws.base_ref,
                    workspace_kind_to_str(root_ws.kind),
                    root_ws.emoji,
                    i64::from(root_ws.is_pinned),
                    i64::from(root_ws.is_sleeping),
                    root_ws.sort_order,
                    i64::from(root_ws.is_archived),
                    root_ws.deleted_at_ms.map(u64::cast_signed),
                    root_ws.created_at_ms.cast_signed(),
                    root_ws.updated_at_ms.cast_signed(),
                ],
            )?;
            Ok(persisted)
        })();

        match res {
            Ok(persisted) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(persisted)
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms
             FROM projects ORDER BY group_name ASC, created_at_ms ASC",
        )?;
        let rows = stmt.query_map([], Self::map_project_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_project(&self, id: &str) -> Result<Option<ProjectRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.query_row(
            "SELECT id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms
             FROM projects WHERE id = ?1",
            params![id],
            Self::map_project_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn get_project_by_root(
        &self,
        root_path: &str,
    ) -> Result<Option<ProjectRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.query_row(
            "SELECT id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms
             FROM projects WHERE root_path = ?1",
            params![root_path],
            Self::map_project_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn update_project_metadata(
        &self,
        id: &str,
        patch: ProjectMetadataPatch,
        updated_at_ms: u64,
    ) -> Result<ProjectRecord, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<ProjectRecord, StorageError> {
            let mut proj = conn
                .query_row(
                    "SELECT id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms
                     FROM projects WHERE id = ?1",
                    params![id],
                    Self::map_project_row,
                )
                .optional()?
                .ok_or_else(|| StorageError::NotFound(id.to_owned()))?;

            if let Some(name) = patch.name {
                proj.name = name;
            }
            if let Some(kind) = patch.kind {
                proj.kind = kind;
            }
            if let Some(hidden) = patch.hidden {
                proj.hidden = hidden;
            }
            if let Some(icon) = patch.icon {
                proj.icon = icon;
            }
            if let Some(group_name) = patch.group_name {
                proj.group_name = group_name;
            }
            proj.updated_at_ms = updated_at_ms;

            conn.execute(
                "UPDATE projects SET name = ?2, kind = ?3, hidden = ?4, icon = ?5, group_name = ?6, updated_at_ms = ?7
                 WHERE id = ?1",
                params![
                    proj.id,
                    proj.name,
                    project_kind_to_str(proj.kind),
                    i64::from(proj.hidden),
                    proj.icon,
                    proj.group_name,
                    proj.updated_at_ms.cast_signed(),
                ],
            )?;
            Ok(proj)
        })();

        match res {
            Ok(p) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(p)
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    /// Upgrades a Folder project to a Git project in-place, preserving project & root workspace IDs.
    pub fn upgrade_project_to_git(
        &self,
        project_id: &str,
        branch: Option<&str>,
        updated_at_ms: u64,
    ) -> Result<ProjectRecord, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<ProjectRecord, StorageError> {
            let proj = conn
                .query_row(
                    "UPDATE projects SET kind = 'git', updated_at_ms = ?2
                     WHERE id = ?1
                     RETURNING id, name, root_path, kind, hidden, icon, group_name, created_at_ms, updated_at_ms",
                    params![project_id, updated_at_ms.cast_signed()],
                    Self::map_project_row,
                )
                .optional()?
                .ok_or_else(|| StorageError::NotFound(project_id.to_owned()))?;

            conn.execute(
                "UPDATE workspaces SET kind = 'worktree', branch = ?2, updated_at_ms = ?3
                 WHERE project_id = ?1 AND path = ?4",
                params![
                    project_id,
                    branch,
                    updated_at_ms.cast_signed(),
                    proj.root_path
                ],
            )?;
            Ok(proj)
        })();

        match res {
            Ok(p) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(p)
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    pub fn delete_project(&self, id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute("DELETE FROM projects WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    pub fn insert_workspace(&self, ws: &WorkspaceRecord) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute(
            "
            INSERT INTO workspaces (
                id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                is_archived, deleted_at_ms, created_at_ms, updated_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
            ",
            params![
                ws.id,
                ws.project_id,
                ws.parent_workspace_id,
                ws.name,
                ws.display_name,
                i64::from(ws.display_name_pinned),
                ws.path,
                ws.branch,
                ws.base_ref,
                workspace_kind_to_str(ws.kind),
                ws.emoji,
                i64::from(ws.is_pinned),
                i64::from(ws.is_sleeping),
                ws.sort_order,
                i64::from(ws.is_archived),
                ws.deleted_at_ms.map(u64::cast_signed),
                ws.created_at_ms.cast_signed(),
                ws.updated_at_ms.cast_signed(),
            ],
        )?;
        Ok(())
    }

    pub fn insert_workspace_or_ignore(&self, ws: &WorkspaceRecord) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "
            INSERT OR IGNORE INTO workspaces (
                id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                is_archived, deleted_at_ms, created_at_ms, updated_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
            ",
            params![
                ws.id,
                ws.project_id,
                ws.parent_workspace_id,
                ws.name,
                ws.display_name,
                i64::from(ws.display_name_pinned),
                ws.path,
                ws.branch,
                ws.base_ref,
                workspace_kind_to_str(ws.kind),
                ws.emoji,
                i64::from(ws.is_pinned),
                i64::from(ws.is_sleeping),
                ws.sort_order,
                i64::from(ws.is_archived),
                ws.deleted_at_ms.map(u64::cast_signed),
                ws.created_at_ms.cast_signed(),
                ws.updated_at_ms.cast_signed(),
            ],
        )?;
        Ok(changed > 0)
    }

    fn map_workspace_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceRecord> {
        let display_pinned: i64 = row.get(5)?;
        let kind_str: String = row.get(9)?;
        let is_pinned: i64 = row.get(11)?;
        let is_sleeping: i64 = row.get(12)?;
        let is_archived: i64 = row.get(14)?;
        let deleted: Option<i64> = row.get(15)?;
        let created: i64 = row.get(16)?;
        let updated: i64 = row.get(17)?;
        Ok(WorkspaceRecord {
            id: row.get(0)?,
            project_id: row.get(1)?,
            parent_workspace_id: row.get(2)?,
            name: row.get(3)?,
            display_name: row.get(4)?,
            display_name_pinned: display_pinned != 0,
            path: row.get(6)?,
            branch: row.get(7)?,
            base_ref: row.get(8)?,
            kind: workspace_kind_from_str(&kind_str),
            emoji: row.get(10)?,
            is_pinned: is_pinned != 0,
            is_sleeping: is_sleeping != 0,
            sort_order: row.get(13)?,
            is_archived: is_archived != 0,
            deleted_at_ms: deleted.map(i64::cast_unsigned),
            created_at_ms: created.cast_unsigned(),
            updated_at_ms: updated.cast_unsigned(),
        })
    }

    pub fn list_workspaces(
        &self,
        include_archived: bool,
    ) -> Result<Vec<WorkspaceRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let sql = if include_archived {
            "SELECT id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
             FROM workspaces ORDER BY is_pinned DESC, sort_order ASC, created_at_ms ASC"
        } else {
            "SELECT id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
             FROM workspaces WHERE is_archived = 0
             ORDER BY is_pinned DESC, sort_order ASC, created_at_ms ASC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], Self::map_workspace_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn list_deleted_workspaces(&self) -> Result<Vec<WorkspaceRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
             FROM workspaces WHERE is_archived = 1
             ORDER BY deleted_at_ms DESC",
        )?;
        let rows = stmt.query_map([], Self::map_workspace_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_workspace(&self, id: &str) -> Result<Option<WorkspaceRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.query_row(
            "SELECT id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
             FROM workspaces WHERE id = ?1",
            params![id],
            Self::map_workspace_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn update_workspace_sleeping(
        &self,
        id: &str,
        sleeping: bool,
        updated_at_ms: u64,
    ) -> Result<WorkspaceRecord, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.query_row(
            "
            UPDATE workspaces SET is_sleeping = ?2, updated_at_ms = ?3
            WHERE id = ?1
            RETURNING id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                      path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                      is_archived, deleted_at_ms, created_at_ms, updated_at_ms
            ",
            params![id, i64::from(sleeping), updated_at_ms.cast_signed()],
            Self::map_workspace_row,
        )
        .optional()?
        .ok_or_else(|| StorageError::NotFound(id.to_owned()))
    }

    pub fn update_workspace_archived(
        &self,
        id: &str,
        archived: bool,
        deleted_at_ms: Option<u64>,
        updated_at_ms: u64,
    ) -> Result<WorkspaceRecord, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.query_row(
            "
            UPDATE workspaces SET is_archived = ?2, deleted_at_ms = ?3, updated_at_ms = ?4
            WHERE id = ?1
            RETURNING id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                      path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                      is_archived, deleted_at_ms, created_at_ms, updated_at_ms
            ",
            params![
                id,
                i64::from(archived),
                deleted_at_ms.map(u64::cast_signed),
                updated_at_ms.cast_signed(),
            ],
            Self::map_workspace_row,
        )
        .optional()?
        .ok_or_else(|| StorageError::NotFound(id.to_owned()))
    }

    pub fn update_workspace_metadata(
        &self,
        id: &str,
        patch: WorkspaceMetadataPatch,
        updated_at_ms: u64,
    ) -> Result<WorkspaceRecord, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<WorkspaceRecord, StorageError> {
            let mut ws = conn
                .query_row(
                    "SELECT id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                            path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                            is_archived, deleted_at_ms, created_at_ms, updated_at_ms
                     FROM workspaces WHERE id = ?1",
                    params![id],
                    Self::map_workspace_row,
                )
                .optional()?
                .ok_or_else(|| StorageError::NotFound(id.to_owned()))?;

            if let Some(expected) = patch.expected_updated_at_ms
                && ws.updated_at_ms != expected
            {
                return Err(StorageError::CasConflict {
                    id: id.to_owned(),
                    expected,
                    actual: ws.updated_at_ms,
                });
            }

            if let Some(dn) = patch.display_name {
                ws.display_name = dn;
            }
            if let Some(p) = patch.display_name_pinned {
                ws.display_name_pinned = p;
            }
            if let Some(e) = patch.emoji {
                ws.emoji = e;
            }
            if let Some(p) = patch.is_pinned {
                ws.is_pinned = p;
            }
            if let Some(s) = patch.sort_order {
                ws.sort_order = s;
            }
            // Strictly monotonic updated_at_ms prevents same-millisecond CAS collisions.
            ws.updated_at_ms = updated_at_ms.max(ws.updated_at_ms.saturating_add(1));

            conn.execute(
                "UPDATE workspaces SET display_name = ?2, display_name_pinned = ?3,
                        emoji = ?4, is_pinned = ?5, sort_order = ?6, updated_at_ms = ?7
                 WHERE id = ?1",
                params![
                    ws.id,
                    ws.display_name,
                    i64::from(ws.display_name_pinned),
                    ws.emoji,
                    i64::from(ws.is_pinned),
                    ws.sort_order,
                    ws.updated_at_ms.cast_signed(),
                ],
            )?;
            Ok(ws)
        })();

        match res {
            Ok(ws) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(ws)
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    pub fn delete_workspace_row(&self, id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute("DELETE FROM workspaces WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    pub fn list_archived_overflow(
        &self,
        retention_limit: usize,
    ) -> Result<Vec<WorkspaceRecord>, StorageError> {
        let deleted = self.list_deleted_workspaces()?;
        if deleted.len() <= retention_limit {
            return Ok(Vec::new());
        }
        Ok(deleted.into_iter().skip(retention_limit).collect())
    }

    pub fn list_deleted_workspaces_oldest_beyond(
        &self,
        max_keep: usize,
    ) -> Result<Vec<WorkspaceRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let offset = i64::try_from(max_keep).unwrap_or(i64::MAX);
        let mut stmt = conn.prepare(
            "SELECT id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
             FROM workspaces
             WHERE is_archived = 1
             ORDER BY COALESCE(deleted_at_ms, 0) DESC, updated_at_ms DESC, rowid DESC
             LIMIT -1 OFFSET ?1",
        )?;
        let rows = stmt.query_map(params![offset], Self::map_workspace_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn delete_archived_workspace_row(&self, id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "DELETE FROM workspaces WHERE id = ?1 AND is_archived = 1",
            params![id],
        )?;
        Ok(changed > 0)
    }

    // --- Workspace Members (Multi-Repo / TaskFolder) ---

    /// Atomically inserts a TaskFolder workspace together with all its members in one transaction.
    pub fn insert_workspace_with_members(
        &self,
        ws: &WorkspaceRecord,
        members: &[WorkspaceMemberRecord],
    ) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<(), StorageError> {
            conn.execute(
                "
                INSERT INTO workspaces (
                    id, project_id, parent_workspace_id, name, display_name, display_name_pinned,
                    path, branch, base_ref, kind, emoji, is_pinned, is_sleeping, sort_order,
                    is_archived, deleted_at_ms, created_at_ms, updated_at_ms
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
                ",
                params![
                    ws.id,
                    ws.project_id,
                    ws.parent_workspace_id,
                    ws.name,
                    ws.display_name,
                    i64::from(ws.display_name_pinned),
                    ws.path,
                    ws.branch,
                    ws.base_ref,
                    workspace_kind_to_str(ws.kind),
                    ws.emoji,
                    i64::from(ws.is_pinned),
                    i64::from(ws.is_sleeping),
                    ws.sort_order,
                    i64::from(ws.is_archived),
                    ws.deleted_at_ms.map(u64::cast_signed),
                    ws.created_at_ms.cast_signed(),
                    ws.updated_at_ms.cast_signed(),
                ],
            )?;
            for member in members {
                conn.execute(
                    "INSERT INTO workspace_members (id, workspace_id, member_name, source_repo_path, member_path, link_kind, branch, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        member.id,
                        member.workspace_id,
                        member.member_name,
                        member.source_repo_path,
                        member.member_path,
                        member.link_kind,
                        member.branch,
                        member.created_at_ms.cast_signed(),
                    ],
                )?;
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(())
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    pub fn insert_workspace_member(
        &self,
        member: &WorkspaceMemberRecord,
    ) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO workspace_members (id, workspace_id, member_name, source_repo_path, member_path, link_kind, branch, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                member.id,
                member.workspace_id,
                member.member_name,
                member.source_repo_path,
                member.member_path,
                member.link_kind,
                member.branch,
                member.created_at_ms.cast_signed(),
            ],
        )?;
        Ok(())
    }

    pub fn insert_workspace_member_or_ignore(
        &self,
        member: &WorkspaceMemberRecord,
    ) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "INSERT OR IGNORE INTO workspace_members (id, workspace_id, member_name, source_repo_path, member_path, link_kind, branch, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                member.id,
                member.workspace_id,
                member.member_name,
                member.source_repo_path,
                member.member_path,
                member.link_kind,
                member.branch,
                member.created_at_ms.cast_signed(),
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn list_workspace_members(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceMemberRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, workspace_id, member_name, source_repo_path, member_path, link_kind, branch, created_at_ms
             FROM workspace_members WHERE workspace_id = ?1 ORDER BY created_at_ms ASC",
        )?;
        let rows = stmt.query_map(params![workspace_id], |row| {
            let created: i64 = row.get(7)?;
            Ok(WorkspaceMemberRecord {
                id: row.get(0)?,
                workspace_id: row.get(1)?,
                member_name: row.get(2)?,
                source_repo_path: row.get(3)?,
                member_path: row.get(4)?,
                link_kind: row.get(5)?,
                branch: row.get(6)?,
                created_at_ms: created.cast_unsigned(),
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn delete_workspace_member(&self, member_id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "DELETE FROM workspace_members WHERE id = ?1",
            params![member_id],
        )?;
        Ok(changed > 0)
    }

    // --- Retired Generated Names Registry ---

    pub fn retire_name(&self, name: &str) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute(
            "INSERT OR REPLACE INTO retired_names (name, retired_at_ms) VALUES (?1, ?2)",
            params![name, now_ms().cast_signed()],
        )?;
        Ok(())
    }

    pub fn is_name_retired(&self, name: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM retired_names WHERE name = ?1",
                params![name],
                |row| row.get(0),
            )
            .optional()?;
        Ok(exists.is_some())
    }

    // --- Pending Crash-Safe Removals ---

    pub fn insert_pending_removal(&self, row: &PendingRemovalRow) -> Result<(), StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO pending_removals (id, workspace_id, original_path, trash_path, dev_ino, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                row.id,
                row.workspace_id,
                row.original_path,
                row.trash_path,
                row.dev_ino,
                row.created_at_ms.cast_signed(),
            ],
        )?;
        Ok(())
    }

    pub fn list_pending_removals(&self) -> Result<Vec<PendingRemovalRow>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut stmt = conn.prepare(
            "SELECT id, workspace_id, original_path, trash_path, dev_ino, created_at_ms
             FROM pending_removals ORDER BY created_at_ms ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let created: i64 = row.get(5)?;
            Ok(PendingRemovalRow {
                id: row.get(0)?,
                workspace_id: row.get(1)?,
                original_path: row.get(2)?,
                trash_path: row.get(3)?,
                dev_ino: row.get(4)?,
                created_at_ms: created.cast_unsigned(),
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn delete_pending_removal(&self, id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute("DELETE FROM pending_removals WHERE id = ?1", params![id])?;
        Ok(changed > 0)
    }

    // --- Settings & UI State Persistence ---

    pub fn get_settings(
        &self,
        keys: Option<&[String]>,
    ) -> Result<std::collections::BTreeMap<String, serde_json::Value>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let mut out = std::collections::BTreeMap::new();
        let mut stmt = conn.prepare(
            "SELECT key, value_json FROM settings WHERE key NOT LIKE 'ui_state:%' ORDER BY key ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (k, raw) = row?;
            if let Some(filter) = keys
                && !filter.iter().any(|wanted| wanted == &k)
            {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                out.insert(k, val);
            }
        }
        Ok(out)
    }

    pub fn set_setting(&self, key: &str, value: &serde_json::Value) -> Result<u64, StorageError> {
        let trimmed = key.trim();
        if trimmed.is_empty() || trimmed.starts_with("ui_state:") {
            return Err(StorageError::NotFound(format!(
                "invalid settings key '{key}'"
            )));
        }
        let raw = serde_json::to_string(value)
            .map_err(|err| StorageError::NotFound(format!("failed to serialize setting: {err}")))?;
        let ts = now_ms();
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute(
            "INSERT INTO settings (key, value_json, updated_at_ms) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms",
            params![trimmed, raw, ts.cast_signed()],
        )?;
        Ok(ts)
    }

    pub fn get_ui_state(
        &self,
        key: &str,
    ) -> Result<(Option<serde_json::Value>, u64, u64), StorageError> {
        let storage_key = format!("ui_state:{}", key.trim());
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT value_json, updated_at_ms FROM settings WHERE key = ?1",
                params![storage_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((raw, updated_i64)) = row else {
            return Ok((None, 0, 0));
        };
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
        let revision = parsed
            .get("revision")
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(1);
        let value = parsed.get("value").cloned();
        Ok((value, revision, updated_i64.cast_unsigned()))
    }

    pub fn save_ui_state_cas(
        &self,
        key: &str,
        value: &serde_json::Value,
        expected_revision: Option<u64>,
    ) -> Result<(u64, u64), StorageError> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err(StorageError::NotFound(
                "ui_state key cannot be empty".to_owned(),
            ));
        }
        let storage_key = format!("ui_state:{trimmed}");
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<(u64, u64), StorageError> {
            let existing: Option<String> = conn
                .query_row(
                    "SELECT value_json FROM settings WHERE key = ?1",
                    params![storage_key],
                    |r| r.get(0),
                )
                .optional()?;
            let current_rev = existing
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                .and_then(|v| v.get("revision").and_then(serde_json::Value::as_u64))
                .unwrap_or(0);
            if let Some(expected) = expected_revision
                && expected != current_rev
            {
                return Err(StorageError::CasConflict {
                    id: trimmed.to_owned(),
                    expected,
                    actual: current_rev,
                });
            }
            let next_rev = current_rev.saturating_add(1);
            let ts = now_ms();
            let envelope = serde_json::json!({
                "revision": next_rev,
                "value": value,
            });
            let raw = serde_json::to_string(&envelope).map_err(|err| {
                StorageError::NotFound(format!("failed to serialize ui_state: {err}"))
            })?;
            conn.execute(
                "INSERT INTO settings (key, value_json, updated_at_ms) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms",
                params![storage_key, raw, ts.cast_signed()],
            )?;
            Ok((next_rev, ts))
        })();
        match res {
            Ok(out) => {
                if let Err(err) = conn.execute_batch("COMMIT;") {
                    let _ = conn.execute_batch("ROLLBACK;");
                    return Err(err.into());
                }
                Ok(out)
            }
            Err(err) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_wal_persists_projects_workspaces_cas_and_deleted_retention() {
        let dir = std::env::temp_dir().join(format!("harpia-db-{}", uuid::Uuid::new_v4()));
        let storage = ProfileStorage::open(&dir);
        assert!(storage.is_ok());
        let Ok(store) = storage else { return };

        let now = now_ms();
        let proj = ProjectRecord {
            id: "proj-1".to_owned(),
            name: "demo".to_owned(),
            root_path: "/tmp/demo".to_owned(),
            kind: ProjectKind::Git,
            hidden: false,
            icon: None,
            group_name: Some("Core".to_owned()),
            created_at_ms: now,
            updated_at_ms: now,
        };
        let root_ws = WorkspaceRecord {
            id: "ws-root".to_owned(),
            project_id: "proj-1".to_owned(),
            parent_workspace_id: None,
            name: "main".to_owned(),
            display_name: Some("Root".to_owned()),
            display_name_pinned: false,
            path: "/tmp/demo".to_owned(),
            branch: Some("main".to_owned()),
            base_ref: None,
            kind: WorkspaceKind::Worktree,
            emoji: None,
            is_pinned: true,
            is_sleeping: false,
            sort_order: 0,
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        assert!(
            store
                .upsert_project_with_root_workspace(&proj, &root_ws)
                .is_ok()
        );

        // CAS mismatch must fail cleanly
        let cas_fail = store.update_workspace_metadata(
            "ws-root",
            WorkspaceMetadataPatch {
                emoji: Some(Some("rocket".to_owned())),
                expected_updated_at_ms: Some(now.saturating_sub(1)),
                ..Default::default()
            },
            now + 5,
        );
        assert!(matches!(cas_fail, Err(StorageError::CasConflict { .. })));

        // Matching CAS succeeds
        let cas_ok = store.update_workspace_metadata(
            "ws-root",
            WorkspaceMetadataPatch {
                emoji: Some(Some("rocket".to_owned())),
                expected_updated_at_ms: Some(now),
                ..Default::default()
            },
            now + 5,
        );
        assert!(cas_ok.is_ok());

        for i in 0..4u64 {
            let ws = WorkspaceRecord {
                id: format!("ws-{i}"),
                project_id: "proj-1".to_owned(),
                parent_workspace_id: None,
                name: format!("branch-{i}"),
                display_name: None,
                display_name_pinned: false,
                path: format!("/tmp/demo-wt-{i}"),
                branch: Some(format!("feat/{i}")),
                base_ref: Some("main".to_owned()),
                kind: WorkspaceKind::Worktree,
                emoji: None,
                is_pinned: false,
                is_sleeping: false,
                sort_order: (i + 1).cast_signed(),
                is_archived: true,
                deleted_at_ms: Some(now + i * 100),
                created_at_ms: now,
                updated_at_ms: now,
            };
            assert!(store.insert_workspace(&ws).is_ok());
        }

        let overflow = store.list_archived_overflow(2);
        assert!(overflow.is_ok());
        if let Ok(ov) = overflow {
            assert_eq!(ov.len(), 2);
            assert_eq!(ov[0].id, "ws-1");
            assert_eq!(ov[1].id, "ws-0");
            for old in ov {
                assert!(
                    store
                        .delete_archived_workspace_row(&old.id)
                        .is_ok_and(|d| d)
                );
            }
        }
        assert!(
            store
                .delete_archived_workspace_row("ws-root")
                .is_ok_and(|d| !d)
        );

        // Off-thread passive WAL checkpoint succeeds
        let ck = store.spawn_passive_wal_checkpoint().join();
        assert!(matches!(ck, Ok(Ok(_))));

        // Retired name registry works
        assert!(store.retire_name("falcon-42").is_ok());
        assert!(store.is_name_retired("falcon-42").is_ok_and(|r| r));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn quarantines_corrupt_db_and_creates_pre_migration_backup() {
        let dir = std::env::temp_dir().join(format!("harpia-db-corrupt-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        let db_path = dir.join("harpia-state.sqlite");
        let _ = fs::write(&db_path, b"this is definitely not a valid sqlite database!");

        let opened = ProfileStorage::open(&dir);
        assert!(opened.is_ok());
        if let Ok(store) = opened {
            assert!(store.quarantined_from().is_some());
            assert!(store.quarantined_from().is_some_and(Path::exists));
        }

        // Verify v1 -> v2 upgrade creates a pre-migration backup in backups/
        let v1_dir = std::env::temp_dir().join(format!("harpia-db-v1-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&v1_dir);
        let v1_db = v1_dir.join("harpia-state.sqlite");
        if let Ok(conn) = Connection::open(&v1_db) {
            let _ = conn.execute_batch(
                "CREATE TABLE projects (
                    id TEXT PRIMARY KEY NOT NULL,
                    name TEXT NOT NULL,
                    root_path TEXT NOT NULL UNIQUE,
                    kind TEXT NOT NULL,
                    hidden INTEGER NOT NULL DEFAULT 0,
                    icon TEXT,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                PRAGMA user_version = 1;",
            );
        }
        let migrated = ProfileStorage::open(&v1_dir);
        assert!(migrated.is_ok());
        let backups_dir = v1_dir.join("backups");
        let has_bak = fs::read_dir(&backups_dir).ok().is_some_and(|rd| {
            rd.flatten()
                .any(|e| e.file_name().to_string_lossy().contains(".pre-v1-"))
        });
        assert!(has_bak, "expected pre-v1 migration backup file");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&v1_dir);
    }

    #[test]
    fn refuses_future_schema_version_fail_closed() {
        let dir = std::env::temp_dir().join(format!("harpia-db-fut-{}", uuid::Uuid::new_v4()));
        let _ = fs::create_dir_all(&dir);
        let db_path = dir.join("harpia-state.sqlite");
        if let Ok(conn) = Connection::open(&db_path) {
            let _ = conn.execute_batch("PRAGMA user_version = 99;");
        }
        assert!(matches!(
            ProfileStorage::open(&dir),
            Err(StorageError::FutureSchema {
                found: 99,
                supported: SCHEMA_VERSION
            })
        ));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_and_ui_state_cas_persist_and_reject_stale_revisions() {
        let dir = std::env::temp_dir().join(format!("harpia-db-set-{}", uuid::Uuid::new_v4()));
        let Ok(store) = ProfileStorage::open(&dir) else {
            return;
        };

        assert!(
            store
                .set_setting("appearance", &serde_json::json!({ "themeMode": "dark" }))
                .is_ok()
        );
        assert!(
            store
                .set_setting("ui_state:forbidden", &serde_json::json!(1))
                .is_err()
        );

        let loaded = store.get_settings(Some(&["appearance".to_owned()]));
        assert!(loaded.is_ok());
        if let Ok(map) = loaded {
            assert_eq!(map.len(), 1);
            assert_eq!(
                map.get("appearance")
                    .and_then(|v| v.get("themeMode"))
                    .and_then(|v| v.as_str()),
                Some("dark")
            );
        }

        let first = store.save_ui_state_cas("shell.layout", &serde_json::json!({ "w": 280 }), None);
        assert!(first.is_ok());
        let rev1 = first.map(|(r, _)| r).unwrap_or(0);
        assert_eq!(rev1, 1);

        // Stale expected_revision must fail with CasConflict
        let stale =
            store.save_ui_state_cas("shell.layout", &serde_json::json!({ "w": 300 }), Some(0));
        assert!(matches!(
            stale,
            Err(StorageError::CasConflict {
                expected: 0,
                actual: 1,
                ..
            })
        ));

        let second =
            store.save_ui_state_cas("shell.layout", &serde_json::json!({ "w": 320 }), Some(1));
        assert!(second.is_ok());
        let state = store.get_ui_state("shell.layout");
        assert!(state.is_ok());
        if let Ok((val, rev, _)) = state {
            assert_eq!(rev, 2);
            assert_eq!(
                val.and_then(|v| v.get("w").and_then(|n| n.as_i64())),
                Some(320)
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_secondary_sqlite_quarantines_corrupt_db_and_reopens_cleanly() {
        let dir = std::env::temp_dir().join(format!("harpia-sec-corrupt-{}", uuid::Uuid::new_v4()));
        assert!(fs::create_dir_all(&dir).is_ok());
        let db_path = dir.join("secondary.db");
        let wal_path = dir.join("secondary.db-wal");
        let shm_path = dir.join("secondary.db-shm");

        assert!(fs::write(&db_path, b"not a valid sqlite database payload").is_ok());
        assert!(fs::write(&wal_path, b"stale wal bytes").is_ok());
        assert!(fs::write(&shm_path, b"stale shm bytes").is_ok());

        let opened = open_secondary_sqlite(&db_path);
        assert!(
            opened.is_ok(),
            "corrupt secondary DB must quarantine and reopen"
        );
        if let Ok(conn) = opened {
            let mode: String = conn
                .query_row("PRAGMA journal_mode;", [], |r| r.get(0))
                .unwrap_or_default();
            assert_eq!(mode.to_ascii_lowercase(), "wal");
            let busy: i64 = conn
                .query_row("PRAGMA busy_timeout;", [], |r| r.get(0))
                .unwrap_or(0);
            assert_eq!(busy, 5000);
            assert!(
                conn.execute_batch(
                    "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);"
                )
                .is_ok()
            );
        }

        let entries: Vec<String> = fs::read_dir(&dir)
            .ok()
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        assert!(
            entries
                .iter()
                .any(|n| n.starts_with("secondary.db.corrupt-")
                    && !n.ends_with("-wal")
                    && !n.ends_with("-shm")),
            "expected quarantined corrupt db file in {entries:?}"
        );

        // Verify sidecar quarantine helper atomically moves main DB + -wal + -shm sidecars.
        let sidecar_db = dir.join("with-sidecars.db");
        let sidecar_wal = dir.join("with-sidecars.db-wal");
        let sidecar_shm = dir.join("with-sidecars.db-shm");
        assert!(fs::write(&sidecar_db, b"corrupt main").is_ok());
        assert!(fs::write(&sidecar_wal, b"corrupt wal").is_ok());
        assert!(fs::write(&sidecar_shm, b"corrupt shm").is_ok());

        let q_res = quarantine_secondary_sqlite(&sidecar_db);
        assert!(q_res.is_ok());
        if let Ok(q_path) = q_res {
            assert!(q_path.exists());
            let mut q_wal = q_path.as_os_str().to_os_string();
            q_wal.push("-wal");
            let mut q_shm = q_path.as_os_str().to_os_string();
            q_shm.push("-shm");
            assert!(PathBuf::from(q_wal).exists());
            assert!(PathBuf::from(q_shm).exists());
            assert!(!sidecar_db.exists());
            assert!(!sidecar_wal.exists());
            assert!(!sidecar_shm.exists());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
