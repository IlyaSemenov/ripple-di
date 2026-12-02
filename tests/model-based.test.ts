import { expect, it } from "bun:test"

import type { Dependency, Provision, Runtime, Scope } from "ripple-di"
import {
  createRuntime,
  MissingProviderError,
  provide,
  provideFactory,
  withoutProvider,
} from "ripple-di"

interface Box {
  readonly value: number
}

interface InputNode {
  readonly kind: "input"
}

interface FactoryNode {
  readonly kind: "factory"
  readonly dependencies: readonly number[]
  readonly operation: ModelOperation
}

type ModelNode = InputNode | FactoryNode
type ModelOperation = "sum" | "weighted" | "conditional"

type OverrideKind = "borrowed" | "owned" | "factory" | "missing"

interface ReferenceBinding {
  readonly id: string
  /** Value that the binding supplies, or `undefined` when it removes the provider. */
  readonly value: number | undefined
  readonly home: ReferenceScope
}

interface ReferenceScope {
  readonly name: string
  readonly depth: number
  readonly parent?: ReferenceScope
  readonly bindings: ReadonlyMap<number, ReferenceBinding>
}

interface ReferenceValue {
  readonly value: number
  readonly bindings: ReadonlyMap<number, string>
  /** Owner of a created value, or the scope that provides a borrowed one. */
  readonly home: ReferenceScope
}

/** Expected disposal of a value that Ripple DI owns, in the order the owner registers it. */
interface OwnedValue {
  readonly order: number
  readonly nodeIndex: number
  /** For a provided value, the receiving scope; for a factory result, the owner predicted by the model at the first successful probe of that value. */
  owner?: ReferenceScope
}

interface ScopePair {
  readonly actual: Scope
  readonly reference: ReferenceScope
  readonly parent?: ScopePair
}

/** State of one seed that scope generation shares. */
interface ModelRun {
  readonly random: Random
  readonly runtime: Runtime
  readonly runtimeReference: ReferenceScope
  readonly inputCount: number
  readonly dependencies: readonly Dependency<Box>[]
  readonly ownedValues: Map<Box, OwnedValue>
}

type Random = ReturnType<typeof createRandom>

// Forty cases give broad deterministic coverage while keeping the default run fast.
// The environment variables of the same names run more seeds or replay a failing one.
const MODEL_SEED_START = readSeedSetting("MODEL_SEED_START", 1, 0)
const MODEL_SEED_COUNT = readSeedSetting("MODEL_SEED_COUNT", 40, 1)

// Each generated graph stays small enough to diagnose directly from its seed.
const MIN_INPUT_COUNT = 3
const MAX_INPUT_COUNT = 5
const MIN_FACTORY_COUNT = 5
const MAX_FACTORY_COUNT = 8
const MIN_FACTORY_DEPENDENCIES = 1
const MAX_FACTORY_DEPENDENCIES = 3

// Override values use a disjoint range so failures visibly identify their source.
const MIN_DEFAULT_VALUE = 1
const MAX_DEFAULT_VALUE = 20
const MIN_OVERRIDE_VALUE = 21
const MAX_OVERRIDE_VALUE = 80
const MAX_OVERRIDES_PER_SCOPE = 3
// A factory that catches the failed read of an input without a provider uses this value instead.
const MISSING_INPUT_VALUE = 0

// Arithmetic stays bounded while still producing different transitive results.
const WEIGHTED_OPERATION_FACTOR = 31
const MODEL_VALUE_MODULUS = 100_000
// Conditional nodes choose a branch from the parity of dependency #1.
const CONDITIONAL_BRANCH_MODULUS = 2

// Numerical Recipes LCG parameters provide a simple reproducible 32-bit stream.
const LCG_MULTIPLIER = 1_664_525
const LCG_INCREMENT = 1_013_904_223

const MODEL_OPERATIONS: readonly ModelOperation[] = ["sum", "weighted", "conditional"]
const OVERRIDE_KINDS: readonly OverrideKind[] = ["borrowed", "owned", "factory", "missing"]

const ROOT_SCOPE_INDEX = 0
const LEVEL_ONE_SCOPE_INDEX = 1
const LEVEL_TWO_SCOPE_INDEX = 2
const SIBLING_SCOPE_INDEX = 3

// One test per seed keeps each run within the per-test timeout however many seeds run.
for (let seed = MODEL_SEED_START; seed < MODEL_SEED_START + MODEL_SEED_COUNT; seed += 1) {
  it(`matches values, identity sharing, ownership, and disposal for seed ${seed}`, () =>
    verifySeed(seed))
}

async function verifySeed(seed: number) {
  const random = createRandom(seed)
  const runtime = createRuntime({ name: `model-${seed}` })
  const inputCount = random.integer(MIN_INPUT_COUNT, MAX_INPUT_COUNT)
  const factoryCount = random.integer(MIN_FACTORY_COUNT, MAX_FACTORY_COUNT)
  const model: ModelNode[] = []
  const dependencies: Dependency<Box>[] = []
  const ownedValues = new Map<Box, OwnedValue>()
  const disposals: Box[] = []
  const dispose = (box: Box) => {
    disposals.push(box)
  }

  // The runtime root holds the built-in providers and owns the values built only from them.
  const defaultBindings = new Map<number, ReferenceBinding>()
  const runtimeReference: ReferenceScope = {
    name: "runtime",
    depth: 0,
    bindings: defaultBindings,
  }

  for (let index = 0; index < inputCount; index += 1) {
    const defaultValue = random.integer(MIN_DEFAULT_VALUE, MAX_DEFAULT_VALUE)
    model.push({ kind: "input" })
    defaultBindings.set(index, {
      id: `default:${index}`,
      value: defaultValue,
      home: runtimeReference,
    })
    dependencies.push(
      runtime.defineDependency(() => createBox(ownedValues, index, defaultValue), {
        name: `input-${index}`,
        dispose,
      }),
    )
  }

  for (let index = inputCount; index < inputCount + factoryCount; index += 1) {
    const isInitialFactory = index === inputCount
    const dependencyCount = isInitialFactory
      ? MAX_FACTORY_DEPENDENCIES
      : random.integer(MIN_FACTORY_DEPENDENCIES, Math.min(MAX_FACTORY_DEPENDENCIES, index))
    const node: FactoryNode = {
      kind: "factory",
      dependencies: random.distinctIntegers(dependencyCount, 0, index - 1),
      operation: isInitialFactory
        ? "conditional"
        : valueAt(
            MODEL_OPERATIONS,
            random.integer(0, MODEL_OPERATIONS.length - 1),
            "model operation",
          ),
    }
    model.push(node)
    const read = (dependencyIndex: number) =>
      readOrMissing(valueAt(dependencies, dependencyIndex, "factory dependency"))?.value ??
      MISSING_INPUT_VALUE
    dependencies.push(
      runtime.defineDependency(() => createBox(ownedValues, index, evaluateNode(node, read)), {
        name: `factory-${index}`,
        dispose,
      }),
    )
  }

  const run: ModelRun = {
    random,
    runtime,
    runtimeReference,
    inputCount,
    dependencies,
    ownedValues,
  }
  const root = createRandomScope(run, ROOT_SCOPE_INDEX)
  const level1 = createRandomScope(run, LEVEL_ONE_SCOPE_INDEX, root)
  const level2 = createRandomScope(run, LEVEL_TWO_SCOPE_INDEX, level1)
  const sibling = createRandomScope(run, SIBLING_SCOPE_INDEX, root)
  const scopes = [root, level1, level2, sibling]

  const probes = scopes.flatMap((scope, scopeIndex) =>
    model.map((_node, nodeIndex) => ({ scope, scopeIndex, nodeIndex })),
  )
  random.shuffle(probes)

  const actualValues = new Map<string, Box>()
  const references = new Map<string, ReferenceValue>()
  for (const probe of probes) {
    const key = `${probe.scopeIndex}:${probe.nodeIndex}`
    const location = `seed=${seed} scope=${probe.scopeIndex} node=${probe.nodeIndex}`
    const reference = resolveReference(model, probe.nodeIndex, probe.scope.reference, new Map())
    const dependency = valueAt(dependencies, probe.nodeIndex, "probe dependency")
    const actual = readOrMissing(() => probe.scope.actual.resolve(dependency))
    if (!actual || !reference) {
      if (actual || reference) {
        throw new Error(
          `${location}: ${actual ? `resolved ${actual.value}` : "missing provider"} !== ` +
            `${reference ? reference.value : "missing provider"}`,
        )
      }
      continue
    }
    actualValues.set(key, actual)
    references.set(key, reference)
    if (actual.value !== reference.value) {
      throw new Error(`${location}: ${actual.value} !== ${reference.value}`)
    }
    const owned = ownedValues.get(actual)
    if (owned) {
      if (owned.owner && owned.owner !== reference.home) {
        throw new Error(
          `${location}: one value is predicted to belong to both ` +
            `${owned.owner.name} and ${reference.home.name}`,
        )
      }
      owned.owner = reference.home
    }
  }

  for (const owned of ownedValues.values()) {
    if (!owned.owner) {
      throw new Error(
        `seed=${seed} node=${owned.nodeIndex}: no probe returned value #${owned.order}`,
      )
    }
  }

  for (let scopeIndex = LEVEL_ONE_SCOPE_INDEX; scopeIndex < scopes.length; scopeIndex += 1) {
    const scope = valueAt(scopes, scopeIndex, "scope under comparison")
    if (!scope.parent) {
      throw new Error(`seed=${seed}: child scope has no parent`)
    }
    const parentIndex = scopes.indexOf(scope.parent)
    for (let nodeIndex = 0; nodeIndex < model.length; nodeIndex += 1) {
      const childKey = `${scopeIndex}:${nodeIndex}`
      const parentKey = `${parentIndex}:${nodeIndex}`
      const childReference = references.get(childKey)
      const parentReference = references.get(parentKey)
      // A dependency without a provider has no value whose identity could be shared.
      if (!childReference || !parentReference) {
        continue
      }
      const sameBindings = mapsEqual(childReference.bindings, parentReference.bindings)
      const sameIdentity =
        mapValue(actualValues, childKey, "child value") ===
        mapValue(actualValues, parentKey, "parent value")
      if (sameBindings !== sameIdentity) {
        throw new Error(
          `seed=${seed} scope=${scopeIndex} node=${nodeIndex}: ` +
            `sameBindings=${sameBindings}, sameIdentity=${sameIdentity}`,
        )
      }
    }
  }

  // Closing a scope before its descendants force-closes them.
  const closeOrder = [...scopes]
  random.shuffle(closeOrder)
  const openScopes = new Set(scopes.map(scope => scope.reference))
  const disposed = new Set<Box>()
  if (disposals.length > 0) {
    throw new Error(`seed=${seed}: a value was disposed before any scope closed`)
  }
  let checkedDisposals = 0
  for (const scope of closeOrder) {
    const closing = [...openScopes].filter(open => isAncestorOrSelf(scope.reference, open))
    for (const closed of closing) {
      openScopes.delete(closed)
    }
    await scope.actual.close()
    verifyDisposals(
      `seed=${seed} closing ${scope.reference.name}`,
      disposals.slice(checkedDisposals),
      closing,
      ownedValues,
      disposed,
    )
    checkedDisposals = disposals.length
  }
  await runtime.dispose()
  verifyDisposals(
    `seed=${seed} disposing the runtime`,
    disposals.slice(checkedDisposals),
    [runtimeReference],
    ownedValues,
    disposed,
  )
  expect(disposed.size).toBe(ownedValues.size)
}

/** Creates matching actual and reference scopes with random input overrides under the given parent or the runtime root. */
function createRandomScope(run: ModelRun, scopeIndex: number, parent?: ScopePair): ScopePair {
  const { random } = run
  const parentReference = parent?.reference ?? run.runtimeReference
  const bindings = new Map<number, ReferenceBinding>()
  const reference: ReferenceScope = {
    name: `scope-${scopeIndex}`,
    depth: parentReference.depth + 1,
    parent: parentReference,
    bindings,
  }
  const overrideCount = random.integer(0, Math.min(MAX_OVERRIDES_PER_SCOPE, run.inputCount))
  const inputs = random.distinctIntegers(overrideCount, 0, run.inputCount - 1)
  const provisions: Provision[] = []

  for (const input of inputs) {
    const dependency = valueAt(run.dependencies, input, "overridden input")
    const kind = valueAt(
      OVERRIDE_KINDS,
      random.integer(0, OVERRIDE_KINDS.length - 1),
      "override kind",
    )
    const value = random.integer(MIN_OVERRIDE_VALUE, MAX_OVERRIDE_VALUE)
    bindings.set(input, {
      id: `${scopeIndex}:${input}`,
      value: kind === "missing" ? undefined : value,
      home: reference,
    })
    if (kind === "borrowed") {
      provisions.push(provide(dependency, { value }))
    } else if (kind === "owned") {
      // The scope registers owned provided values during scope creation, before any factory results it owns.
      const box = createBox(run.ownedValues, input, value, reference)
      provisions.push(provide(dependency, box, { dispose: true }))
    } else if (kind === "factory") {
      provisions.push(provideFactory(dependency, () => createBox(run.ownedValues, input, value)))
    } else {
      provisions.push(withoutProvider(dependency))
    }
  }

  return {
    actual: (parent?.actual ?? run.runtime).createScope(provisions),
    reference,
    parent,
  }
}

/** Creates a value that Ripple DI owns and records its creation order. */
function createBox(
  ownedValues: Map<Box, OwnedValue>,
  nodeIndex: number,
  value: number,
  owner?: ReferenceScope,
): Box {
  const box = { value }
  ownedValues.set(box, { order: ownedValues.size, nodeIndex, owner })
  return box
}

/** Reads a value, or returns `undefined` when its dependency has no provider. */
function readOrMissing(read: () => Box): Box | undefined {
  try {
    return read()
  } catch (error) {
    if (error instanceof MissingProviderError) {
      return undefined
    }
    throw error
  }
}

/** Resolves a node from the reference model, or returns `undefined` when it has no provider. */
function resolveReference(
  model: readonly ModelNode[],
  nodeIndex: number,
  scope: ReferenceScope,
  cache: Map<number, ReferenceValue | undefined>,
): ReferenceValue | undefined {
  if (cache.has(nodeIndex)) {
    return cache.get(nodeIndex)
  }
  const node = valueAt(model, nodeIndex, "reference model node")

  let result: ReferenceValue | undefined
  if (node.kind === "input") {
    const binding = findBinding(scope, nodeIndex)
    result =
      binding.value === undefined
        ? undefined
        : {
            value: binding.value,
            bindings: new Map([[nodeIndex, binding.id]]),
            home: binding.home,
          }
  } else {
    const readValues: ReferenceValue[] = []
    let hasFailedRead = false
    const value = evaluateNode(node, dependencyIndex => {
      const dependency = resolveReference(model, dependencyIndex, scope, cache)
      if (!dependency) {
        hasFailedRead = true
        return MISSING_INPUT_VALUE
      }
      readValues.push(dependency)
      return dependency.value
    })
    const bindings = new Map<number, string>()
    for (const dependency of readValues) {
      for (const [input, binding] of dependency.bindings) {
        bindings.set(input, binding)
      }
    }
    if (hasFailedRead) {
      // After a failed read, the requesting scope owns the factory result, so the model gives that result a scope-specific identity.
      bindings.set(nodeIndex, `unshared:${scope.name}`)
      result = { value, bindings, home: scope }
    } else {
      // A built-in provider lives in the runtime root, which is never deeper than the home of dependency #1.
      result = { value, bindings, home: findDeepestHome(readValues) }
    }
  }

  cache.set(nodeIndex, result)
  return result
}

function evaluateNode(node: FactoryNode, read: (dependencyIndex: number) => number): number {
  const index1 = valueAt(node.dependencies, 0, "factory dependency #1")
  const index2 = node.dependencies[1] ?? index1
  const index3 = node.dependencies[2] ?? index1
  const value1 = read(index1)
  if (node.operation === "sum") {
    return (value1 + read(index2)) % MODEL_VALUE_MODULUS
  }
  if (node.operation === "weighted") {
    return (value1 * WEIGHTED_OPERATION_FACTOR + read(index2)) % MODEL_VALUE_MODULUS
  }
  return value1 % CONDITIONAL_BRANCH_MODULUS === 0 ? read(index2) : read(index3)
}

function findBinding(scope: ReferenceScope, input: number): ReferenceBinding {
  for (let cursor: ReferenceScope | undefined = scope; cursor; cursor = cursor.parent) {
    const binding = cursor.bindings.get(input)
    if (binding) {
      return binding
    }
  }
  throw new Error(`Missing reference binding of input ${input}.`)
}

function findDeepestHome(values: readonly ReferenceValue[]): ReferenceScope {
  const first = valueAt(values, 0, "value read by a factory")
  return values.reduce(
    (deepest, { home }) => (home.depth > deepest.depth ? home : deepest),
    first.home,
  )
}

function isAncestorOrSelf(ancestor: ReferenceScope, scope: ReferenceScope): boolean {
  for (let cursor: ReferenceScope | undefined = scope; cursor; cursor = cursor.parent) {
    if (cursor === ancestor) {
      return true
    }
  }
  return false
}

/** Checks that exactly the values owned by the closing scopes are disposed, each once and in reverse creation order within its owner. */
function verifyDisposals(
  label: string,
  disposals: readonly Box[],
  closing: readonly ReferenceScope[],
  ownedValues: ReadonlyMap<Box, OwnedValue>,
  disposed: Set<Box>,
): void {
  const lastOrders = new Map<ReferenceScope, number>()
  for (const box of disposals) {
    const owned = ownedValues.get(box)
    if (!owned?.owner) {
      throw new Error(`${label}: disposed borrowed value ${box.value}`)
    }
    const name = `value #${owned.order} of node ${owned.nodeIndex}`
    if (disposed.has(box)) {
      throw new Error(`${label}: disposed ${name} twice`)
    }
    disposed.add(box)
    if (!closing.includes(owned.owner)) {
      throw new Error(`${label}: disposed ${name} of open ${owned.owner.name}`)
    }
    const lastOrder = lastOrders.get(owned.owner)
    if (lastOrder !== undefined && owned.order > lastOrder) {
      throw new Error(`${label}: disposed ${name} after older value #${lastOrder}`)
    }
    lastOrders.set(owned.owner, owned.order)
  }

  for (const [box, owned] of ownedValues) {
    if (owned.owner && closing.includes(owned.owner) && !disposed.has(box)) {
      throw new Error(
        `${label}: value #${owned.order} of node ${owned.nodeIndex} owned by ` +
          `${owned.owner.name} was not disposed`,
      )
    }
  }
}

function mapsEqual(left: ReadonlyMap<number, string>, right: ReadonlyMap<number, string>): boolean {
  if (left.size !== right.size) {
    return false
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false
    }
  }
  return true
}

/** Reads an integer setting of at least `minimum` from the environment, or returns `fallback` when it is unset. */
function readSeedSetting(name: string, fallback: number, minimum: number): number {
  const text = process.env[name]
  if (text === undefined || text === "") {
    return fallback
  }
  const value = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum}, got "${text}".`)
  }
  return value
}

function createRandom(seed: number) {
  // `>>> 0` keeps every state transition in the unsigned 32-bit domain.
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, LCG_MULTIPLIER) + LCG_INCREMENT) >>> 0
    return state
  }

  return {
    integer(minimum: number, maximum: number) {
      return minimum + (next() % (maximum - minimum + 1))
    },
    distinctIntegers(count: number, minimum: number, maximum: number) {
      const values = new Set<number>()
      while (values.size < count) {
        values.add(minimum + (next() % (maximum - minimum + 1)))
      }
      return [...values]
    },
    shuffle<T>(values: T[]) {
      for (let index = values.length - 1; index > 0; index -= 1) {
        const swap = next() % (index + 1)
        const temporary = valueAt(values, index, "shuffle value")
        values[index] = valueAt(values, swap, "shuffle swap value")
        values[swap] = temporary
      }
    },
  }
}

function valueAt<T>(values: readonly T[], index: number, label: string): T {
  const value = values[index]
  if (value === undefined) {
    throw new Error(`Missing ${label} at index ${index}.`)
  }
  return value
}

function mapValue<K, V>(values: ReadonlyMap<K, V>, key: K, label: string): V {
  const value = values.get(key)
  if (value === undefined) {
    throw new Error(`Missing ${label}.`)
  }
  return value
}
