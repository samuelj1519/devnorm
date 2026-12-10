---
id: ui
rules: [production-recovery]
sources: [standard/4-交互与界面.md]
---
# Interface & UX Floor (Clean-Room from Standard 4.2)

Verify on the real built UI across a complete user task, not static screenshots alone:
- **Journey & navigation**: clear primary action, visible current location/scope, no dead ends across device sizes.
- **Hierarchy & states**: explicit empty, loading, partial, error, and offline states; preserve user input on failure.
- **Input & safety**: minimal required input; destructive or irreversible actions require explicit confirmation or undo.
- **Accessibility (WCAG 2.2 AA)**: text contrast `>= 4.5:1`, UI/large text `>= 3:1`, target size `>= 24×24 px`, full keyboard focus order and screen-reader labels.
- **AI/automation UX**: show scope and authority before acting; keep actions inspectable and reversible where possible.
- Capture real interaction evidence + screenshots; mark untested platforms `not_run`.
