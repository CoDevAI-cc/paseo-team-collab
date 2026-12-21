<!--
Please follow this template whether opening a PR via the web UI, `gh pr create`, or any other tool.
Title format: English Conventional Commits, <= 72 chars: `<type>(<scope>): <imperative summary>`
Allowed types: feat | fix | perf | refactor | test | docs | chore
-->

### Linked issue

Closes #

<!-- Or: Refs # / internal ref on one line if there is no GitHub issue. -->

### Type of change

- [ ] Bug fix
- [ ] New feature
- [ ] Enhancement
- [ ] Refactor
- [ ] Docs
- [ ] Chore

### Reasoning

<!-- Briefly describe what was wrong or missing and how this PR solves it, grounded in real user flows. If you cannot explain this briefly, the PR is probably too big. -->

### Goals

<!-- Bullet list of what this PR accomplishes, including key requirements or acceptance criteria. -->

### Non-goals

<!-- Bullet list of what this PR intentionally does not accomplish, plus notable trade-offs or follow-ups. -->

### QA

<!--
Include evidence someone else can verify, not just a summary:
- For bug fixes: how you reproduced the bug before and confirmed it is fixed after.
- For UI changes: sanitized before/after screenshots or recording from `npm run preview` (never real workspaces or private data).
- For behavior changes: commands run with their actual output, plus affected platforms (Web / Desktop / iOS / Android).
-->

### Checklist

- [ ] PR title follows English Conventional Commits (`<= 72` chars, no trailing period, no Chinese mixing or ad-hoc tags)
- [ ] One focused change (well scoped; no unrelated refactors or mixed topics)
- [ ] Plugin constraints verified (host module allowlist, settings schema compatibility, RPC/contribution IDs)
- [ ] `npm run check:agent` passes
- [ ] `npm run preview:verify` passes (if `client/` UI or styles changed)
- [ ] Tests added or updated for changed behavior (bug fixes include a failing-before regression test)
- [ ] Docs / OpenSpec archive updated if applicable
