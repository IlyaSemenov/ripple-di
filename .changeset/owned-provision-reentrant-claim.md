---
"ripple-di": patch
---

Fix double disposal of a value when its `Symbol.dispose` or `Symbol.asyncDispose` getter creates another scope with the same provision.
