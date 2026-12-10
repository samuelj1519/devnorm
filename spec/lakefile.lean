import Lake
open Lake DSL

package «devnorm-spec» where
  moreLeanArgs := #["-DwarningAsError=true"]

@[default_target]
lean_lib «DevNormSpec» where
