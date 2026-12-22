---
"ripple-di": patch
---

Fix a value never being cleaned up when it is first requested while a scope or installation it depends on is closing.
