use std::net::SocketAddr;

use anyhow::{Context, Result};
use serde::Deserialize;

pub const DEFAULT_SIP_DOMAIN: &str = "cattle-not-pets.cse356.compas.cs.stonybrook.edu";

#[derive(Deserialize, Clone, Debug)]
pub struct Settings {
    pub db_url: String,
    pub sip_domain: String,
    pub admin_token: String,
    pub listen: SocketAddr,
}

impl Settings {
    pub fn from_env() -> Result<Self> {
        let settings = config::Config::builder()
            .set_default("db_url", "sqlite://pbx.sqlite?mode=rwc")?
            .set_default("listen", "127.0.0.1:8080")?
            .set_default("sip_domain", DEFAULT_SIP_DOMAIN)?
            .set_default("admin_token", "9b30618c6270a4191949277e1483d0b5")?
            .add_source(config::Environment::with_prefix("PBX"))
            .build()?;

        settings
            .try_deserialize()
            .context("failed to deserialize config")
    }
}
