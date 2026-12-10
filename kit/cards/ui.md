---
id: ui
rules: [production-recovery]
sources: [standard/4-交互与界面.md]
---
# Interface & UX Floor (Clean-Room from Standard 4.2)

Verify on the real built UI across a complete user task:
- **Journey**: clear primary action, visible scope/location, no dead ends across viewports.
- **States**: explicit empty, loading, partial, error, offline; preserve user input on failure.
- **Safety**: minimal required input; destructive/irreversible actions require confirmation or undo.
- **WCAG 2.2 AA**: contrast `>= 4.5:1` (UI/large `>= 3:1`), target `>= 24×24 px`, keyboard focus order, accessible labels.
- **AI UX**: show scope/authority before acting; keep actions inspectable/reversible.
- Run one-command UI runtime self-check (console errors, overflow, a11y) + screenshots; untested → `not_run`.
