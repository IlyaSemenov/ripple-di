// A module that imports its own copy of the package, which the package test installs beside it.

import * as ripple from "ripple-di"

export { ripple }

export const useBase = ripple.defineDependency(() => 1)
