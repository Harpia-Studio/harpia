use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePolicyInput {
    pub channel: String,
    pub current_version: String,
    pub candidate_version: String,
    pub published_age_hours: u64,
    pub rollout_delay_hours: u64,
    pub active_terminals: usize,
    pub active_orchestration_runs: usize,
    pub is_remote_server: bool,
    pub allow_remote_auto_update: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReadinessResult {
    pub allowed: bool,
    pub deferred_reason: Option<String>,
}

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw
        .trim()
        .strip_prefix('v')
        .unwrap_or(raw.trim())
        .split(['-', '+'])
        .next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Evaluates whether an auto-update may install right now, enforcing SemVer anti-downgrade,
/// valid channel policy, channel rollout delays, active terminal/orchestration install holds,
/// and remote-server release policy.
pub fn evaluate_install_readiness(input: &UpdatePolicyInput) -> UpdateReadinessResult {
    if !matches!(input.channel.as_str(), "prod" | "preview" | "dev") {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some(format!("unknown release channel '{}'", input.channel)),
        };
    }
    let Some(cur) = parse_semver_tuple(&input.current_version) else {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some("invalid current_version format".to_owned()),
        };
    };
    let Some(cand) = parse_semver_tuple(&input.candidate_version) else {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some("invalid candidate_version format".to_owned()),
        };
    };
    if cand <= cur {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some(
                "candidate version is not newer than current version (downgrade/same blocked)"
                    .to_owned(),
            ),
        };
    }
    if input.is_remote_server && !input.allow_remote_auto_update {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some("remote server auto-update is disabled by policy".to_owned()),
        };
    }
    let min_channel_delay = if input.channel == "prod" { 24 } else { 0 };
    let required_delay = input.rollout_delay_hours.max(min_channel_delay);
    if input.published_age_hours < required_delay {
        let remaining = required_delay - input.published_age_hours;
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some(format!(
                "channel '{}' rollout delay active ({remaining}h remaining)",
                input.channel
            )),
        };
    }
    if input.active_terminals > 0 {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some(format!(
                "install hold: {} active terminal session(s)",
                input.active_terminals
            )),
        };
    }
    if input.active_orchestration_runs > 0 {
        return UpdateReadinessResult {
            allowed: false,
            deferred_reason: Some(format!(
                "install hold: {} active orchestration run(s)",
                input.active_orchestration_runs
            )),
        };
    }
    UpdateReadinessResult {
        allowed: true,
        deferred_reason: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn updater_enforces_anti_downgrade_rollout_delay_remote_policy_and_active_holds() {
        let base = UpdatePolicyInput {
            channel: "prod".to_owned(),
            current_version: "0.2.0".to_owned(),
            candidate_version: "0.3.0".to_owned(),
            published_age_hours: 48,
            rollout_delay_hours: 24,
            active_terminals: 0,
            active_orchestration_runs: 0,
            is_remote_server: false,
            allow_remote_auto_update: false,
        };
        assert!(evaluate_install_readiness(&base).allowed);

        // Downgrade must be blocked
        let mut downgrade = base.clone();
        downgrade.candidate_version = "0.1.9".to_owned();
        assert!(!evaluate_install_readiness(&downgrade).allowed);

        // Prod minimum 24h rollout delay cannot be bypassed with rollout_delay_hours=0
        let mut spoofed_delay = base.clone();
        spoofed_delay.rollout_delay_hours = 0;
        spoofed_delay.published_age_hours = 2;
        assert!(!evaluate_install_readiness(&spoofed_delay).allowed);

        // Active PTY hold blocks install
        let mut with_pty = base.clone();
        with_pty.active_terminals = 1;
        assert!(!evaluate_install_readiness(&with_pty).allowed);

        // Active orchestration hold blocks install
        let mut with_run = base.clone();
        with_run.active_orchestration_runs = 2;
        assert!(!evaluate_install_readiness(&with_run).allowed);

        // Remote server policy blocks unless explicitly enabled
        let mut remote = base;
        remote.is_remote_server = true;
        assert!(!evaluate_install_readiness(&remote).allowed);
    }
}
