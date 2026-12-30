# Specification: Expert Recipe Scoring Foundation

## ADDED Requirements

### Requirement: Structured `SCORE:` Line Parsing and Redaction

The system SHALL parse structured recipe review lines matching `SCORE: <recipeId@vN | adhoc:<shortName>> | <pass|rework|fail> | <0-100> | miss=<comma-separated phrases or none>` without executing backtracking-prone regexes or persisting sensitive content.

#### Scenario: Standard formal and adhoc lines parse with bounded miss tags

- **WHEN** a line contains `SCORE: code-review@v2 | pass | 92 | miss=missing_test，边界漏判, missing_test`
- **THEN** the parser returns `recipeId = "code-review"`, `recipeVersion = "v2"`, `outcome = "pass"`, `score = 92`, and deduplicated `missTags = ["missing_test", "边界漏判"]`
- **WHEN** a line contains `SCORE: adhoc:hotfix-1 | rework | 70 | miss=无`
- **THEN** the parser returns `recipeId = "adhoc:hotfix-1"`, `recipeVersion = null`, `outcome = "rework"`, `score = 70`, and `missTags = []`

#### Scenario: Invalid scores, outcomes, control characters, and unsafe tags are rejected or dropped

- **WHEN** a line contains a non-integer or out-of-range score (`101`, `-1`, `4.5`), an invalid outcome (`pass_first`, `unreviewed`), or ASCII control characters
- **THEN** the parser rejects the line
- **WHEN** a `miss=` tag contains plaintext credentials (`Bearer`, `sk-`, `ghp_`, `glpat_`, `PRIVATE KEY`, `password=`, `token=`), sensitive absolute paths, or `MEMORY.md` references
- **THEN** the unsafe tag is dropped and never persisted into `miss_tags_json`

#### Scenario: Multi-line input selects the last valid score line

- **WHEN** text contains multiple `SCORE:` lines including an earlier valid line and a later valid line (or trailing invalid line)
- **THEN** `extractLatestRecipeScore` returns the last valid parsed score

### Requirement: `bots.sqlite` v18 Dispatch Attribution and Scoring Schema

`BotMemoryStore` SHALL migrate `bots.sqlite` from version `17` to `18` idempotently while creating a pre-migration WAL-safe backup and preserving `bot_memory_fts` `tokenize='trigram'` and all existing records.

#### Scenario: Upgrading an existing v17 database creates a backup and preserves data

- **WHEN** `BotMemoryStore` opens a populated `v17` `bots.sqlite`
- **THEN** it creates a `bots.sqlite.pre-v18-*.bak` snapshot with `0o600` permissions before applying DDL, adds the 8 nullable `bot_dispatches` columns and sparse indexes, sets `PRAGMA user_version = 18`, keeps `bot_memory_fts` using `tokenize='trigram'`, and preserves existing `bot_dispatches` and searchable `bot_memory_docs` rows

#### Scenario: Scoring refuses conflicting recipe attribution

- **WHEN** `recordDispatchScore` is called for a dispatch that already records `recipe_id = "code-review"` and `recipe_version = "v1"` with an incoming score claiming `code-review@v2`
- **THEN** it fails with `errorCode = "recipe_mismatch"` and leaves the existing row and `recipe_digest` unchanged

### Requirement: Exact `turn_events.dispatch_id` Linkage

`UsageLedger` SHALL add nullable `dispatch_id` and a sparse partial index to `turn_events`, and usage joins SHALL match strictly without time-window heuristics.

#### Scenario: Dispatch usage join follows exact precedence

- **WHEN** joining a dispatch with `turn_events`
- **THEN** it matches first by exact `dispatch_id`, falls back only to exact `(target_agent_id, turn_id)`, and otherwise reports `joinQuality = "unlinked"` with `usage = null`
