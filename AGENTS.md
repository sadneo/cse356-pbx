## General

Don't create new documentation files, including READMEs, unless explicitly told to do so. When
making changes, remind the user to update documentation accordingly, but give them the option to
delegate it to you.

## Nix

Use nix3 commands and run `nix flake check` and `nix fmt` to check your work. Don't use impure
evaluation unless absolutely necessary.

## Rust

Always check the latest versions of a dependency before adding it to Cargo.toml. You should always
use the latest version available unless there is a justifiable reason not to. If this is the case,
explain your reasoning to the user.

Use flat module style: instead of `foo/mod.rs`, use `foo.rs`.
