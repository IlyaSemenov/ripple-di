// Uses two copies of the package; `ripple-di/shared` must already be loaded.

import * as application from "ripple-di"

import { ripple as library, useBase } from "./library/index.mjs"

const useDouble = application.defineDependency(() => useBase() * 2)

console.log(
  JSON.stringify({
    separateExports: Object.keys(application).filter(name => application[name] !== library[name]),
    overridden: await library.withOverrides(application.provide(useBase, 5), () => useDouble()),
  }),
)
