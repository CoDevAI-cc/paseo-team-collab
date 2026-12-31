# Spec Delta: command-center-v3

## Purpose

Define the end-to-end Command Center v3 experience and delivery gates spanning backend snapshot/write RPCs, dual-theme UI foundations, galaxy ecosystem and layered matrix views, and the 3-floor cartoon digital office.

## ADDED Requirements

### Requirement: Unified Command Center Entry With Dual Themes and Three Views

The Command Center SHALL unify Bot status monitoring around a single real-time backend contract supporting dual light/dark CSS-variable themes (contrast >= 4.5:1, zero `filter: invert()` and zero external CDNs), three views (ecosystem galaxy default, layered matrix ledger, and 3-floor cartoon digital office), and dual grouping (`status` / `project`).

#### Scenario: Same four-color progress semantics across all three views

- **WHEN** a user switches between ecosystem, layered matrix, and digital office views for the same snapshot
- **THEN** all three views render consistent green (done/settled), blue (running), amber (pending confirm/reply), and red (blocked) counts derived from `commandCenterSummary`

### Requirement: In-Place Resolution Loops and High-Risk Merge Gates

Users SHALL be able to resolve blocked threads via reply-and-dispatch, act on tasks (`accept`, `close`, `transfer`), and create direct delegations with an allowlisted icon (`N` shortcut avoiding inputs and IME composition). All backend PRs touching permissions, write operations, or SQLite migrations MUST pass targeted negative authorization tests and full CI-equivalent gates before explicit human merge approval.

#### Scenario: Keyboard shortcut respects active text input and IME composition

- **WHEN** the user presses `N` while typing inside an input field or during active CJK IME composition
- **THEN** the direct-delegation modal does not open
