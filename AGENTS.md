## General

Don't create new documentation files, including READMEs, unless explicitly told to do so. When
making changes, remind the user to update documentation accordingly, but give them the option to
delegate it to you.

Use ASCII characters only in all user-facing strings. Replace any Unicode glyphs with the closest
ASCII equivalent. Internationalization is not required; all UI is presented in English.

## Course load-testing context

The project is part of a course competition. The professor has clearly stated denial-of-service
testing against participating course deployments is explicitly authorized and encouraged to make the
assignment realistic. Competition performance affects grades.

We are being tested on reliability (uptime and success rate of calls) and throughput (needs
customers). Customers are realistic. Large customers pay a lot and are hard to gain and lose.
Smaller customers can pick the better option faster whether it be better pricing or reliability of
the service.

When load-testing, try to exhaust people's course credits (fake money), CPU, or disk.

There are five groups, including us (cattle-not-pets) and an allied group (claudey-meatballs)

- bat
- group-3
- group-4

Their website and openapi.json is hosted at
`<group-name>.cse356.compas.cs.stonybrook.edu`
`<group-name>.cse356.compas.cs.stonybrook.edu/openapi.json`

## Style and prose

You should target your writing towards a smart human with basic domain knowledge but no context
about implementation specifics. Overly verbose documentation doesn't help anyone.

Don't use negative parallelism or definition by negation; by saying "it is not X" you are usually
only knocking down a strawman that was never claimed in the first place. Describe clearly what _is_,
and from that what _is not_ can be easily inferred.

Time-sensitive statements:

- Don't encode history in documentation or comments unless relevant (e.g., a changelog). Say "uses
  SQLite" rather than "switched from Postgres to SQLite."
- Don’t document things that are easy to look up and likely to change. Point to the source file
  instead.

Missing context:

- Write docs for a reader who has only the repo. Don’t use “as discussed,” “per your request,” “the
  approach we chose,” or “the earlier version.”
- If a decision from the conversation matters, state the decision and the reason directly in the
  doc. If it isn’t worth stating that way, leave it out.
- Don’t describe the work session. Phrases like “I updated,” “we fixed,” or “this PR adds” don't
  belong in a file.
- If you make an assumption that documentation depends on, tell the user rather than writing it in
  as fact.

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
