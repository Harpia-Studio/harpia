use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::fs_guard::atomic_write_file;
use crate::storage::{ProfileStorage, StorageError, now_ms};

const ROLLING_BACKUPS: usize = 3;

#[derive(Debug, Error)]
pub enum ProfileError {
    #[error("profile I/O failed for '{path}': {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("profile '{0}' not found")]
    NotFound(String),
    #[error("profile '{0}' already exists")]
    AlreadyExists(String),
    #[error("invalid profile id '{0}'")]
    InvalidId(String),
    #[error("source and target profile cannot be identical ('{0}')")]
    SameProfile(String),
    #[error("cannot transfer project '{0}': missing root workspace")]
    IncompleteProject(String),
    #[error("corrupt profile index and all rolling backups failed recovery")]
    CorruptIndex,
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("fs error: {0}")]
    Fs(#[from] crate::fs_guard::FsGuardError),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileEntry {
    pub id: String,
    pub name: String,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileIndex {
    pub active_profile_id: String,
    pub profiles: Vec<ProfileEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MoveIntentStage {
    Copying,
    DeletingSource,
    Committed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveIntentRecord {
    pub id: String,
    pub source_profile_id: String,
    pub target_profile_id: String,
    pub project_id: String,
    pub delete_source: bool,
    pub stage: MoveIntentStage,
    pub created_at_ms: u64,
}

/// Exclusive OS file lock guard using Rust stdlib `File::lock`.
pub struct FileLockGuard {
    _file: fs::File,
}

impl FileLockGuard {
    pub fn acquire(lock_path: &Path) -> Result<Self, ProfileError> {
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent).map_err(|source| ProfileError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|source| ProfileError::Io {
                path: lock_path.to_path_buf(),
                source,
            })?;
        file.lock().map_err(|source| ProfileError::Io {
            path: lock_path.to_path_buf(),
            source,
        })?;
        Ok(Self { _file: file })
    }
}

pub struct ProfileRegistry {
    instance_dir: PathBuf,
}

impl ProfileRegistry {
    pub fn new(instance_dir: PathBuf) -> Self {
        Self { instance_dir }
    }

    fn index_path(&self) -> PathBuf {
        self.instance_dir.join("profiles.json")
    }

    fn lock_path(&self) -> PathBuf {
        self.instance_dir.join("profiles.lock")
    }

    fn intents_dir(&self) -> PathBuf {
        self.instance_dir.join("move-intents")
    }

    fn backup_path(&self, slot: usize) -> PathBuf {
        self.instance_dir.join(format!("profiles.json.bak.{slot}"))
    }

    pub fn profile_data_dir(&self, profile_id: &str) -> Result<PathBuf, ProfileError> {
        validate_profile_id(profile_id)?;
        if profile_id == "default" {
            return Ok(self.instance_dir.clone());
        }
        Ok(self.instance_dir.join("profiles").join(profile_id))
    }

    /// Loads `profiles.json`, automatically recovering from rolling `.bak.1..3` if the primary
    /// index is missing or corrupt. Never rotates a corrupt primary into `.bak.1`.
    pub fn load_index(&self) -> Result<ProfileIndex, ProfileError> {
        let _lock = FileLockGuard::acquire(&self.lock_path())?;
        self.load_index_unlocked()
    }

    fn load_index_unlocked(&self) -> Result<ProfileIndex, ProfileError> {
        let primary = self.index_path();
        let any_backup_exists = (1..=ROLLING_BACKUPS).any(|slot| self.backup_path(slot).exists());
        if !primary.exists() && !any_backup_exists {
            let initial = ProfileIndex {
                active_profile_id: "default".to_owned(),
                profiles: vec![ProfileEntry {
                    id: "default".to_owned(),
                    name: "Default".to_owned(),
                    created_at_ms: now_ms(),
                }],
            };
            self.save_index_unlocked(&initial, false)?;
            return Ok(initial);
        }

        if let Ok(raw) = fs::read(&primary)
            && let Ok(parsed) = serde_json::from_slice::<ProfileIndex>(&raw)
            && Self::is_valid_index(&parsed)
        {
            return Ok(parsed);
        }

        // Primary index missing or corrupt: recover from rolling `.bak.1..=3` without rotating
        // the corrupt primary into `.bak.1`.
        for slot in 1..=ROLLING_BACKUPS {
            let bak = self.backup_path(slot);
            if let Ok(raw) = fs::read(&bak)
                && let Ok(parsed) = serde_json::from_slice::<ProfileIndex>(&raw)
                && Self::is_valid_index(&parsed)
            {
                let _ = self.save_index_unlocked(&parsed, false);
                return Ok(parsed);
            }
        }

        Err(ProfileError::CorruptIndex)
    }

    fn is_valid_index(index: &ProfileIndex) -> bool {
        !index.profiles.is_empty()
            && validate_profile_id(&index.active_profile_id).is_ok()
            && index
                .profiles
                .iter()
                .all(|p| validate_profile_id(&p.id).is_ok())
            && index
                .profiles
                .iter()
                .any(|p| p.id == index.active_profile_id)
    }

    fn save_index_unlocked(
        &self,
        index: &ProfileIndex,
        rotate_primary: bool,
    ) -> Result<(), ProfileError> {
        let primary = self.index_path();
        if rotate_primary && primary.exists() {
            for slot in (1..ROLLING_BACKUPS).rev() {
                let from = self.backup_path(slot);
                let to = self.backup_path(slot + 1);
                if let Ok(bytes) = fs::read(&from) {
                    let _ = atomic_write_file(&to, &bytes);
                }
            }
            if let Ok(bytes) = fs::read(&primary) {
                let _ = atomic_write_file(&self.backup_path(1), &bytes);
            }
        }

        let bytes = serde_json::to_vec_pretty(index)?;
        atomic_write_file(&primary, &bytes)?;
        Ok(())
    }

    pub fn create_profile(&self, id: &str, name: &str) -> Result<ProfileEntry, ProfileError> {
        validate_profile_id(id)?;
        let _lock = FileLockGuard::acquire(&self.lock_path())?;
        let mut index = self.load_index_unlocked()?;
        if index.profiles.iter().any(|p| p.id == id) {
            return Err(ProfileError::AlreadyExists(id.to_owned()));
        }
        let entry = ProfileEntry {
            id: id.to_owned(),
            name: name.trim().to_owned(),
            created_at_ms: now_ms(),
        };
        let dir = self.profile_data_dir(id)?;
        fs::create_dir_all(&dir).map_err(|source| ProfileError::Io { path: dir, source })?;
        index.profiles.push(entry.clone());
        self.save_index_unlocked(&index, true)?;
        Ok(entry)
    }

    pub fn switch_profile(&self, id: &str) -> Result<ProfileIndex, ProfileError> {
        validate_profile_id(id)?;
        let _lock = FileLockGuard::acquire(&self.lock_path())?;
        let mut index = self.load_index_unlocked()?;
        if !index.profiles.iter().any(|p| p.id == id) {
            return Err(ProfileError::NotFound(id.to_owned()));
        }
        index.active_profile_id = id.to_owned();
        self.save_index_unlocked(&index, true)?;
        Ok(index)
    }

    /// Journaled cross-profile project copy or move (`moveIntent` crash recovery).
    pub fn transfer_project(
        &self,
        source_profile_id: &str,
        target_profile_id: &str,
        project_id: &str,
        delete_source: bool,
    ) -> Result<MoveIntentRecord, ProfileError> {
        validate_profile_id(source_profile_id)?;
        validate_profile_id(target_profile_id)?;
        if source_profile_id == target_profile_id {
            return Err(ProfileError::SameProfile(source_profile_id.to_owned()));
        }
        let _lock = FileLockGuard::acquire(&self.lock_path())?;
        let index = self.load_index_unlocked()?;
        if !index.profiles.iter().any(|p| p.id == source_profile_id) {
            return Err(ProfileError::NotFound(source_profile_id.to_owned()));
        }
        if !index.profiles.iter().any(|p| p.id == target_profile_id) {
            return Err(ProfileError::NotFound(target_profile_id.to_owned()));
        }

        let intent = MoveIntentRecord {
            id: uuid::Uuid::new_v4().to_string(),
            source_profile_id: source_profile_id.to_owned(),
            target_profile_id: target_profile_id.to_owned(),
            project_id: project_id.to_owned(),
            delete_source,
            stage: MoveIntentStage::Copying,
            created_at_ms: now_ms(),
        };
        self.write_intent(&intent)?;
        self.execute_intent(intent)
    }

    /// Resumes any interrupted `moveIntent` files left behind by a prior crash.
    pub fn recover_pending_move_intents(&self) -> Result<usize, ProfileError> {
        let dir = self.intents_dir();
        if !dir.exists() {
            return Ok(0);
        }
        let _lock = FileLockGuard::acquire(&self.lock_path())?;
        if !dir.exists() {
            return Ok(0);
        }
        let mut recovered = 0usize;
        let entries = fs::read_dir(&dir).map_err(|source| ProfileError::Io {
            path: dir.clone(),
            source,
        })?;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read(&path) else {
                continue;
            };
            let Ok(intent) = serde_json::from_slice::<MoveIntentRecord>(&raw) else {
                let _ = fs::remove_file(&path);
                continue;
            };
            self.execute_intent(intent)?;
            recovered += 1;
        }
        Ok(recovered)
    }

    fn intent_path(&self, id: &str) -> PathBuf {
        self.intents_dir().join(format!("{id}.json"))
    }

    fn write_intent(&self, intent: &MoveIntentRecord) -> Result<(), ProfileError> {
        let bytes = serde_json::to_vec_pretty(intent)?;
        atomic_write_file(&self.intent_path(&intent.id), &bytes)?;
        Ok(())
    }

    fn execute_intent(
        &self,
        mut intent: MoveIntentRecord,
    ) -> Result<MoveIntentRecord, ProfileError> {
        if intent.source_profile_id == intent.target_profile_id {
            let _ = fs::remove_file(self.intent_path(&intent.id));
            return Err(ProfileError::SameProfile(intent.source_profile_id));
        }
        let index = self.load_index_unlocked()?;
        if validate_profile_id(&intent.source_profile_id).is_err()
            || validate_profile_id(&intent.target_profile_id).is_err()
            || !index
                .profiles
                .iter()
                .any(|p| p.id == intent.source_profile_id)
            || !index
                .profiles
                .iter()
                .any(|p| p.id == intent.target_profile_id)
        {
            // Remove malformed/orphaned intent so it cannot permanently brick startup recovery.
            let _ = fs::remove_file(self.intent_path(&intent.id));
            return Err(ProfileError::NotFound(intent.target_profile_id));
        }

        let src_dir = self.profile_data_dir(&intent.source_profile_id)?;
        let dst_dir = self.profile_data_dir(&intent.target_profile_id)?;
        let src_store = ProfileStorage::open(&src_dir)?;
        let dst_store = ProfileStorage::open(&dst_dir)?;

        if intent.stage == MoveIntentStage::Copying {
            let Some(proj) = src_store.get_project(&intent.project_id)? else {
                let _ = fs::remove_file(self.intent_path(&intent.id));
                return Err(ProfileError::IncompleteProject(intent.project_id));
            };
            let src_workspaces: Vec<_> = src_store
                .list_workspaces(true)?
                .into_iter()
                .filter(|w| w.project_id == proj.id)
                .collect();

            let Some(root_ws) = src_workspaces.iter().find(|w| w.path == proj.root_path) else {
                let _ = fs::remove_file(self.intent_path(&intent.id));
                return Err(ProfileError::IncompleteProject(intent.project_id));
            };

            let persisted_proj = dst_store.upsert_project_with_root_workspace(&proj, root_ws)?;
            let dst_root_ws_id = dst_store
                .list_workspaces(true)?
                .into_iter()
                .find(|w| w.project_id == persisted_proj.id && w.path == persisted_proj.root_path)
                .map(|w| w.id)
                .unwrap_or_else(|| root_ws.id.clone());

            // Topologically order non-root workspaces (parents before children) so FK constraints
            // never fail or silently drop child workspaces regardless of pin/sort_order.
            let mut remaining: Vec<_> = src_workspaces
                .iter()
                .filter(|w| w.path != proj.root_path)
                .cloned()
                .collect();
            let mut inserted_ids: std::collections::HashSet<String> =
                [root_ws.id.clone(), dst_root_ws_id.clone()]
                    .into_iter()
                    .collect();

            while !remaining.is_empty() {
                let mut next_round = Vec::new();
                let mut progressed = false;
                for mut ws in remaining {
                    let parent_ready = ws
                        .parent_workspace_id
                        .as_ref()
                        .is_none_or(|pid| inserted_ids.contains(pid));
                    if !parent_ready {
                        next_round.push(ws);
                        continue;
                    }
                    ws.project_id = persisted_proj.id.clone();
                    if ws.parent_workspace_id.as_deref() == Some(root_ws.id.as_str()) {
                        ws.parent_workspace_id = Some(dst_root_ws_id.clone());
                    }
                    dst_store.insert_workspace_or_ignore(&ws)?;
                    inserted_ids.insert(ws.id.clone());
                    for member in src_store.list_workspace_members(&ws.id)? {
                        let _ = dst_store.insert_workspace_member_or_ignore(&member)?;
                    }
                    progressed = true;
                }
                if !progressed {
                    // Break any orphaned/cyclic parent reference by clearing parent_workspace_id.
                    for mut ws in next_round {
                        ws.project_id = persisted_proj.id.clone();
                        ws.parent_workspace_id = None;
                        dst_store.insert_workspace_or_ignore(&ws)?;
                        inserted_ids.insert(ws.id.clone());
                        for member in src_store.list_workspace_members(&ws.id)? {
                            let _ = dst_store.insert_workspace_member(&member);
                        }
                    }
                    break;
                }
                remaining = next_round;
            }

            if intent.delete_source {
                intent.stage = MoveIntentStage::DeletingSource;
                self.write_intent(&intent)?;
            } else {
                intent.stage = MoveIntentStage::Committed;
                self.write_intent(&intent)?;
            }
        }

        if intent.stage == MoveIntentStage::DeletingSource {
            let _ = src_store.delete_project(&intent.project_id)?;
            intent.stage = MoveIntentStage::Committed;
            self.write_intent(&intent)?;
        }

        let _ = fs::remove_file(self.intent_path(&intent.id));
        Ok(intent)
    }
}

fn validate_profile_id(id: &str) -> Result<(), ProfileError> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ProfileError::InvalidId(id.to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use harpia_protocol::{ProjectKind, ProjectRecord, WorkspaceKind, WorkspaceRecord};

    #[test]
    fn recovers_corrupt_profile_index_from_rolling_backup() {
        let dir = std::env::temp_dir().join(format!("harpia-prof-{}", uuid::Uuid::new_v4()));
        let reg = ProfileRegistry::new(dir.clone());
        assert!(reg.load_index().is_ok());
        assert!(reg.create_profile("work", "Work").is_ok());
        assert!(reg.switch_profile("work").is_ok());

        // Corrupt primary profiles.json
        let _ = fs::write(dir.join("profiles.json"), b"{corrupt json");
        let recovered = reg.load_index();
        assert!(recovered.is_ok());
        if let Ok(idx) = recovered {
            assert!(idx.profiles.iter().any(|p| p.id == "work"));
        }

        // Same-profile transfer rejected
        assert!(matches!(
            reg.transfer_project("default", "default", "p1", true),
            Err(ProfileError::SameProfile(_))
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_intent_transfers_project_and_recovers_interrupted_move() {
        let dir = std::env::temp_dir().join(format!("harpia-move-{}", uuid::Uuid::new_v4()));
        let reg = ProfileRegistry::new(dir.clone());
        assert!(reg.load_index().is_ok());
        assert!(reg.create_profile("team", "Team").is_ok());

        let src_store = ProfileStorage::open(&dir);
        assert!(src_store.is_ok());
        let Ok(src) = src_store else { return };
        let now = now_ms();
        let proj = ProjectRecord {
            id: "proj-move".to_owned(),
            name: "alpha".to_owned(),
            root_path: "/tmp/alpha".to_owned(),
            kind: ProjectKind::Folder,
            hidden: false,
            icon: None,
            group_name: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        let root_ws = WorkspaceRecord {
            id: "ws-alpha".to_owned(),
            project_id: "proj-move".to_owned(),
            parent_workspace_id: None,
            name: "alpha".to_owned(),
            display_name: None,
            display_name_pinned: false,
            path: "/tmp/alpha".to_owned(),
            branch: None,
            base_ref: None,
            kind: WorkspaceKind::Folder,
            emoji: None,
            is_pinned: false,
            is_sleeping: false,
            sort_order: 0,
            is_archived: false,
            deleted_at_ms: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        assert!(
            src.upsert_project_with_root_workspace(&proj, &root_ws)
                .is_ok()
        );

        let intent = MoveIntentRecord {
            id: "crash-1".to_owned(),
            source_profile_id: "default".to_owned(),
            target_profile_id: "team".to_owned(),
            project_id: "proj-move".to_owned(),
            delete_source: true,
            stage: MoveIntentStage::Copying,
            created_at_ms: now,
        };
        assert!(reg.write_intent(&intent).is_ok());

        let count = reg.recover_pending_move_intents();
        assert!(matches!(count, Ok(1)));

        assert!(src.get_project("proj-move").is_ok_and(|p| p.is_none()));
        let dst_dir = reg.profile_data_dir("team");
        assert!(dst_dir.is_ok());
        if let Ok(d) = dst_dir
            && let Ok(dst) = ProfileStorage::open(&d)
        {
            assert!(dst.get_project("proj-move").is_ok_and(|p| p.is_some()));
            assert!(dst.get_workspace("ws-alpha").is_ok_and(|w| w.is_some()));
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
