## General

Don't create new documentation files, including READMEs, unless explicitly told to do so. When
making changes, remind the user to update documentation accordingly, but give them the option to
delegate it to you.

Use ASCII characters only in all user-facing strings. Replace any Unicode glyphs with the closest
ASCII equivalent. Internationalization is not required; all UI is presented in English.

## Nix

Use nix3 commands and run `nix flake check` and `nix fmt` to check your work. Don't use impure
evaluation unless absolutely necessary.

## Dependencies

Always check the latest versions of a dependency before adding it to a manifest. You should always
use the latest version available unless there is a justifiable reason not to. If this is the case,
explain your reasoning to the user.

In almost all cases, you should use a library to solve a programming problem instead of implementing
a solution by hand, if one exists. If there are several candidate libraries, present a comparison to
the user and let them choose between them. Be proactive about searching for libraries to handle
complex or correctness-sensitive implementations.
