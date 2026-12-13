namespace DevNorm

abbrev Rev := Nat

structure Pair where
  base : Rev
  candidate : Rev
deriving DecidableEq, Repr

inductive Perm where
  | commitTask
  | pushTask
  | commitTarget
  | pushTarget
  | merge
  | publish
  | install
deriving DecidableEq, Repr

def Perm.toString : Perm → String
  | .commitTask   => "commitTask"
  | .pushTask     => "pushTask"
  | .commitTarget => "commitTarget"
  | .pushTarget   => "pushTarget"
  | .merge        => "merge"
  | .publish      => "publish"
  | .install      => "install"

def Perm.needsTrustedFull : Perm → Bool
  | .commitTarget | .pushTarget | .merge | .publish => true
  | .commitTask | .pushTask | .install => false

abbrev Auth := List Perm

structure Evidence where
  pair : Pair
  trusted : Bool
deriving DecidableEq, Repr

inductive Phase where
  | assess
  | plan
  | work
  | ready
  | done
  | blocked
deriving DecidableEq, Repr

inductive Guard where
  | priorReview
  | currentProof
  | independentReview
  | trustedFull
  | authorized
deriving DecidableEq, Repr

def Guard.all : List Guard :=
  [.priorReview, .currentProof, .independentReview, .trustedFull, .authorized]

def Guard.toString : Guard → String
  | .priorReview       => "priorReview"
  | .currentProof      => "currentProof"
  | .independentReview => "independentReview"
  | .trustedFull       => "trustedFull"
  | .authorized        => "authorized"

structure GateSpec where
  op : Perm
  requires : List String
  ruleId : String
deriving Repr

structure ProtocolConfig where
  id : String
  specFile : String
  cfgFile : String
  specification : String
  constants : List (String × String)
  invariants : List String
  properties : List String
  mutatedGuards : List String
  mutationInvariants : List (String × String) := []
deriving Repr

structure Rule where
  id : String
  version : Nat
  sectionPath : String
  zh : String
  en : String
  appliesSummary : String
  requiredGuards : List String
  cards : List String
  theorems : List String
deriving Repr

end DevNorm
