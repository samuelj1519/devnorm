# Design

Trace one task from first action to recipient. Keep priorities and avoid forbidden effects. If the goal is unclear, contrast concrete outcomes on one input before writing.

- Slice end-to-end. For nontrivial changes compare at least two viable designs on equal terms. Start with **subtraction** (which layer, state or concept can be removed while still meeting the user's goal?) and **user friction** (do setup steps, required flags or permission prompts decrease or increase?). Weigh migration, operations, checks and rework by owner over time.
- Trace rules, conflicts and precedence to one owner. Map stable IDs, facts vs views, legal transitions, final writer, isolation and recovery. Verify assumptions that could rule out a design with the smallest read-only check.
- Pin preconditions, order, real entrypoint, independent expectations, failure criteria and unaffected data for each critical behavior before coding.
- For formal changes touching core journeys, contracts, auth/trust, shared writes, persistent data/migrations, concurrency or irreversible effects, load `verify-design.md` and get a fresh non-author design review before dependent implementation.
- Check routing with `dn route --task "<summary>" [risk flags]`. Do not treat routing output as write authority.
