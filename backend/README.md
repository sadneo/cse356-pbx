# PBX configuration service

## Adding new modules

Add a new crate that exports a `router()` function:

### pbx-my-mod/src/lib.rs

```rust
pub fn router() -> pbx_common::AppRouter {
    Router::new().route("/hello", get(|| async { "hi!" }));
}
```

Next, add it to the main `pbx` crate:

### pbx/src/main.rs

```rust
let router = Router::new()
    .nest("/fs", pbx_freeswitch::router())
    .nest("/my-mod", pbx_my_mod::router()) // <-- your module!
    .with_state(state);
```

That's it!

Optionally, you can expose other methods for different services to use directly (without going through the API).
