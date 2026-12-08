use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use harpia_protocol::{ProjectKind, ProjectRecord, WorkspaceKind, WorkspaceRecord};
use rusqlite::{Connection, OptionalExtension, params};
use thiserror::Error;

pub const SCHEMA_VERSION: i32 = 1;
pub const DEFAULT_DELETED_RETENTION: usize = 50;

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
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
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
pub struct WorkspaceMetadataPatch {
    pub display_name: Option<Option<String>>,
    pub display_name_pinned: Option<bool>,
    pub emoji: Option<Option<String>>,
    pub is_pinned: Option<bool>,
    pub sort_order: Option<i64>,
}

pub struct ProfileStorage {
    conn: Mutex<Connection>,
    db_path: PathBuf,
}

impl ProfileStorage {
    pub fn open(instance_dir: &Path) -> Result<Self, StorageError> {
        fs::create_dir_all(instance_dir)
            .map_err(|err| StorageError::CreateDir(instance_dir.to_path_buf(), err))?;
        let db_path = instance_dir.join("harpia-state.sqlite");
        let conn = Connection::open(&db_path)?;
        conn.busy_timeout(Duration::from_secs(5))?;

        let version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(StorageError::FutureSchema {
                found: version,
                supported: SCHEMA_VERSION,
            });
        }

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA checkpoint_fullfsync = ON;
            PRAGMA journal_size_limit = 8388608;
            PRAGMA auto_vacuum = INCREMENTAL;
            PRAGMA foreign_keys = ON;
            ",
        )?;

        if version < SCHEMA_VERSION {
            Self::migrate_v1(&conn)?;
        }

        Ok(Self {
            conn: Mutex::new(conn),
            db_path,
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn migrate_v1(conn: &Connection) -> Result<(), StorageError> {
        conn.execute_batch("BEGIN IMMEDIATE;")?;
        let res = (|| -> Result<(), StorageError> {
            let current: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            if current > SCHEMA_VERSION {
                return Err(StorageError::FutureSchema {
                    found: current,
                    supported: SCHEMA_VERSION,
                });
            }
            if current < SCHEMA_VERSION {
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
            }
            Ok(())
        })();

        match res {
            Ok(()) => {
                conn.execute_batch("COMMIT;")?;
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
        let created: i64 = row.get(6)?;
        let updated: i64 = row.get(7)?;
        Ok(ProjectRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            root_path: row.get(2)?,
            kind: project_kind_from_str(&kind_str),
            hidden: hidden_int != 0,
            icon: row.get(5)?,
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
                INSERT INTO projects (id, name, root_path, kind, hidden, icon, created_at_ms, updated_at_ms)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                ON CONFLICT(root_path) DO UPDATE SET
                    name = excluded.name,
                    kind = excluded.kind,
                    hidden = excluded.hidden,
                    icon = excluded.icon,
                    updated_at_ms = excluded.updated_at_ms
                RETURNING id, name, root_path, kind, hidden, icon, created_at_ms, updated_at_ms
                ",
                params![
                    project.id,
                    project.name,
                    project.root_path,
                    project_kind_to_str(project.kind),
                    i64::from(project.hidden),
                    project.icon,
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
                conn.execute_batch("COMMIT;")?;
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
            "SELECT id, name, root_path, kind, hidden, icon, created_at_ms, updated_at_ms
             FROM projects ORDER BY created_at_ms ASC",
        )?;
        let rows = stmt.query_map([], Self::map_project_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn get_project(&self, id: &str) -> Result<Option<ProjectRecord>, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        conn.query_row(
            "SELECT id, name, root_path, kind, hidden, icon, created_at_ms, updated_at_ms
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
            "SELECT id, name, root_path, kind, hidden, icon, created_at_ms, updated_at_ms
             FROM projects WHERE root_path = ?1",
            params![root_path],
            Self::map_project_row,
        )
        .optional()
        .map_err(Into::into)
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
            ws.updated_at_ms = updated_at_ms;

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
                conn.execute_batch("COMMIT;")?;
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

    /// Returns archived overflow candidates beyond `retention_limit` without deleting them yet,
    /// so disk cleanup can run before removing rows atomically with `AND is_archived = 1`.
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

    pub fn delete_archived_workspace_row(&self, id: &str) -> Result<bool, StorageError> {
        let conn = self.conn.lock().map_err(|_| StorageError::LockPoisoned)?;
        let changed = conn.execute(
            "DELETE FROM workspaces WHERE id = ?1 AND is_archived = 1",
            params![id],
        )?;
        Ok(changed > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_wal_persists_projects_workspaces_and_enforces_deleted_retention() {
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

        // Retention limit 2 selects oldest two (ws-1, ws-0); guarded delete refuses active ws-root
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

        let remaining = store.list_deleted_workspaces();
        assert!(remaining.is_ok());
        if let Ok(rem) = remaining {
            assert_eq!(rem.len(), 2);
            assert_eq!(rem[0].id, "ws-3");
            assert_eq!(rem[1].id, "ws-2");
        }

        let _ = fs::remove_dir_all(&dir);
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
}
