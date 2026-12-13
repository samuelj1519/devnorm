---
id: ui
rules: [production-recovery]
sources: [standard/4-交互与界面.md]
synced: 2.1.0
---
# UI acceptance

Observe a first-use task on the built UI without coaching.
- Check primary action, scope, outcome vs intent, prototype if any, narrow layout, dark mode, reduced motion and transparency.
- Empty, partial, offline and error states need recovery. Keep input. Show progress, last safe cancel, later lookup and supported undo.
- WCAG AA: 4.5:1 text, 3:1 large text/icons, 24×24 px targets, names, non-color cues, visible ordered focus, Esc and keyboard use.
- Confirm target, scope and impact for destructive, external or paid actions. Label AI limits. Reject a wrong suggestion and verify original intact, nothing sent. Preview or undo writes. Keep a manual high-risk path.
- Run runtime checks (console, layout, accessibility), capture screenshots and mark untested paths `not_run`.
