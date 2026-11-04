use anyhow::Result;
use axum::Router;
use pbx_common::config::Settings;
use tokio::net::TcpListener;
use tokio::signal::unix::SignalKind;
use tracing::level_filters::LevelFilter;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::builder()
                .with_default_directive(LevelFilter::INFO.into())
                .from_env_lossy(),
        )
        .init();

    let config = Settings::from_env()?;

    tracing::info!(?config, "PBX listener ready");

    let listener = TcpListener::bind(config.listen).await?;
    let state = pbx_common::AppState::new(config, ());

    let router = Router::new()
        .nest("/fs", pbx_freeswitch::router())
        .with_state(state);

    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown())
        .await?;

    Ok(())
}

async fn shutdown() {
    let interrupt = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl-C handler");
    };

    let terminate = async {
        tokio::signal::unix::signal(SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };

    tokio::select! { _ = interrupt => {}, _ = terminate => {} }
}
