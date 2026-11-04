pub mod config;

#[derive(Clone)]
pub struct AppState {
    /// Application configuration
    config: config::Settings,
    /// Database connection (placeholder)
    conn: (),
}

impl AppState {
    pub fn new(config: config::Settings, conn: ()) -> Self {
        Self { config, conn }
    }

    pub fn config(&self) -> &config::Settings {
        &self.config
    }
}

pub type AppRouter = axum::Router<AppState>;
