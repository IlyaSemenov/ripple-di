// Copies of the same version have compatible types, and copies of different versions do not.

import { type Dependency, provide } from "ripple-di"

import { useValue } from "./library/dependencies.ts"
import { useValue as useOtherValue } from "./other/dependencies.ts"

export const dependency: Dependency<number> = useValue
export const provision = provide(useValue, 1)

// @ts-expect-error The dependency comes from another version.
provide(useOtherValue, 1)
