use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum AppChannel {
    Prod,
    Preview,
    Dev,
}

impl AppChannel {
    pub fn parse_strict(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "prod" | "production" => Some(Self::Prod),
            "preview" | "staging" | "beta" => Some(Self::Preview),
            "dev" | "development" => Some(Self::Dev),
            _ => None,
        }
    }

    pub fn from_identifier(identifier: &str) -> Option<Self> {
        if identifier == "dev.getharpia.studio" || identifier == "dev.getharpia.app" {
            Some(Self::Prod)
        } else if identifier == "dev.getharpia.preview" {
            Some(Self::Preview)
        } else if identifier == "dev.getharpia.dev" || identifier.starts_with("dev.getharpia.dev.")
        {
            Some(Self::Dev)
        } else {
            None
        }
    }

    pub fn from_env() -> Self {
        if let Ok(val) = std::env::var("HARPIA_CHANNEL")
            && let Some(parsed) = Self::parse_strict(&val)
        {
            return parsed;
        }
        if let Some(compile_time) = option_env!("HARPIA_BUILD_CHANNEL")
            && let Some(parsed) = Self::parse_strict(compile_time)
        {
            return parsed;
        }
        if cfg!(debug_assertions) {
            Self::Dev
        } else {
            Self::Prod
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Prod => "prod",
            Self::Preview => "preview",
            Self::Dev => "dev",
        }
    }

    pub fn identity(self) -> ChannelIdentity {
        match self {
            Self::Prod => ChannelIdentity {
                channel: Self::Prod,
                identifier: "dev.getharpia.studio".to_owned(),
                product_name: "Harpia".to_owned(),
                binary_name: "harpia".to_owned(),
                data_dir_name: "harpia".to_owned(),
            },
            Self::Preview => ChannelIdentity {
                channel: Self::Preview,
                identifier: "dev.getharpia.preview".to_owned(),
                product_name: "Harpia Preview".to_owned(),
                binary_name: "harpia-preview".to_owned(),
                data_dir_name: "harpia-preview".to_owned(),
            },
            Self::Dev => ChannelIdentity {
                channel: Self::Dev,
                identifier: "dev.getharpia.dev".to_owned(),
                product_name: "Harpia Dev".to_owned(),
                binary_name: "harpia-dev".to_owned(),
                data_dir_name: "harpia-dev".to_owned(),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ChannelIdentity {
    pub channel: AppChannel,
    pub identifier: String,
    pub product_name: String,
    pub binary_name: String,
    pub data_dir_name: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_identities_are_strictly_isolated() {
        let prod = AppChannel::Prod.identity();
        let preview = AppChannel::Preview.identity();
        let dev = AppChannel::Dev.identity();

        assert_ne!(prod.identifier, preview.identifier);
        assert_ne!(prod.identifier, dev.identifier);
        assert_ne!(preview.identifier, dev.identifier);

        assert_ne!(prod.data_dir_name, preview.data_dir_name);
        assert_ne!(prod.data_dir_name, dev.data_dir_name);
        assert_ne!(preview.data_dir_name, dev.data_dir_name);

        assert_ne!(prod.binary_name, preview.binary_name);
        assert_ne!(prod.binary_name, dev.binary_name);
        assert_ne!(preview.binary_name, dev.binary_name);
    }

    #[test]
    fn parse_strict_rejects_empty_and_unknown_values() {
        assert_eq!(AppChannel::parse_strict("prod"), Some(AppChannel::Prod));
        assert_eq!(
            AppChannel::parse_strict("PREVIEW"),
            Some(AppChannel::Preview)
        );
        assert_eq!(AppChannel::parse_strict("dev"), Some(AppChannel::Dev));
        assert_eq!(AppChannel::parse_strict(""), None);
        assert_eq!(AppChannel::parse_strict("   "), None);
        assert_eq!(AppChannel::parse_strict("invalid-channel"), None);
    }

    #[test]
    fn from_identifier_maps_dynamic_dev_worktrees() {
        assert_eq!(
            AppChannel::from_identifier("dev.getharpia.studio"),
            Some(AppChannel::Prod)
        );
        assert_eq!(
            AppChannel::from_identifier("dev.getharpia.app"),
            Some(AppChannel::Prod)
        );
        assert_eq!(
            AppChannel::from_identifier("dev.getharpia.preview"),
            Some(AppChannel::Preview)
        );
        assert_eq!(
            AppChannel::from_identifier("dev.getharpia.dev"),
            Some(AppChannel::Dev)
        );
        assert_eq!(
            AppChannel::from_identifier("dev.getharpia.dev.harpia-1234abcd"),
            Some(AppChannel::Dev)
        );
        assert_eq!(AppChannel::from_identifier("com.other.app"), None);
    }
}
