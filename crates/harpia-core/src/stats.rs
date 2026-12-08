use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarpiaStatsSummary {
    pub total_agents_spawned: u64,
    pub total_prs_created: u64,
    pub total_agent_time_ms: u64,
    pub total_workspaces_created: u64,
    pub total_commits_created: u64,
    pub updated_at_ms: u64,
}

pub struct StatsCollector {
    path: PathBuf,
    state: Mutex<HarpiaStatsSummary>,
}

impl StatsCollector {
    pub fn open(instance_dir: &Path) -> Self {
        let path = instance_dir.join("stats.json");
        let loaded = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<HarpiaStatsSummary>(&raw).ok())
            .unwrap_or_default();
        Self {
            path,
            state: Mutex::new(loaded),
        }
    }

    pub fn summary(&self) -> HarpiaStatsSummary {
        self.state.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn record(
        &self,
        agents_spawned: u64,
        prs_created: u64,
        agent_time_ms: u64,
        workspaces_created: u64,
        commits_created: u64,
    ) -> Result<HarpiaStatsSummary, String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "stats lock poisoned".to_owned())?;
        guard.total_agents_spawned = guard.total_agents_spawned.saturating_add(agents_spawned);
        guard.total_prs_created = guard.total_prs_created.saturating_add(prs_created);
        guard.total_agent_time_ms = guard.total_agent_time_ms.saturating_add(agent_time_ms);
        guard.total_workspaces_created = guard
            .total_workspaces_created
            .saturating_add(workspaces_created);
        guard.total_commits_created = guard.total_commits_created.saturating_add(commits_created);
        guard.updated_at_ms = crate::storage::now_ms();
        let snapshot = guard.clone();
        drop(guard);

        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = self.path.with_extension("json.tmp");
        let raw = serde_json::to_string_pretty(&snapshot).map_err(|e| e.to_string())?;
        fs::write(&tmp, raw).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.path).map_err(|e| e.to_string())?;
        Ok(snapshot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_collector_persists_and_reloads_counters() {
        let dir = std::env::temp_dir().join(format!("harpia-stats-{}", uuid::Uuid::new_v4()));
        let collector = StatsCollector::open(&dir);
        let updated = collector.record(2, 1, 5_000, 3, 4);
        assert!(updated.is_ok());

        let reloaded = StatsCollector::open(&dir);
        let summary = reloaded.summary();
        assert_eq!(summary.total_agents_spawned, 2);
        assert_eq!(summary.total_prs_created, 1);
        assert_eq!(summary.total_agent_time_ms, 5_000);
        assert_eq!(summary.total_workspaces_created, 3);
        assert_eq!(summary.total_commits_created, 4);

        let _ = fs::remove_dir_all(&dir);
    }
}
