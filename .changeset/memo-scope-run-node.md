---
"ripple-di": patch
---

Fix `scope.run` throwing "A dependency-aware memo requires an object receiver" on Node.js when its callback is a function created with `memoize`.
