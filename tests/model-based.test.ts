import { expect, it } from "bun:test"

import type { Dependency, Provision, Scope } from "ripple-di"
import { createRuntime, provide } from "ripple-di"

interface Box {
  readonly value: number
}

interface InputNode {
  readonly kind: "input"
  readonly defaultValue: number
}

interface FactoryNode {
  readonly kind: "factory"
  readonly dependencies: readonly number[]
  readonly operation: ModelOperation
}

type ModelNode = InputNode | FactoryNode
type ModelOperation = "sum" | "weighted" | "conditional"

interface ReferenceBinding {
  readonly id: string
  readonly value: number
}

interface ReferenceScope {
  readonly parent?: ReferenceScope
  readonly overrides: ReadonlyMap<number, ReferenceBinding>
}

interface ReferenceValue {
  readonly value: number
  readonly bindings: ReadonlyMap<number, string>
}

interface ScopePair {
  readonly actual: Scope
  readonly reference: ReferenceScope
  readonly parent?: ScopePair
}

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

// Arithmetic stays bounded while still producing different transitive results.
const WEIGHTED_OPERATION_FACTOR = 31
const MODEL_VALUE_MODULUS = 100_000
// Conditional nodes choose a branch from the parity of dependency #1.
const CONDITIONAL_BRANCH_MODULUS = 2

// Numerical Recipes LCG parameters provide a simple reproducible 32-bit stream.
const LCG_MULTIPLIER = 1_664_525
const LCG_INCREMENT = 1_013_904_223

const MODEL_OPERATIONS: readonly ModelOperation[] = ["sum", "weighted", "conditional"]

const ROOT_SCOPE_INDEX = 0
const LEVEL_ONE_SCOPE_INDEX = 1
const LEVEL_TWO_SCOPE_INDEX = 2
const SIBLING_SCOPE_INDEX = 3

// One test per seed keeps each run within the per-test timeout however many seeds run.
for (let seed = MODEL_SEED_START; seed < MODEL_SEED_START + MODEL_SEED_COUNT; seed += 1) {
  it(`matches values and identity sharing for seed ${seed}`, () => verifySeed(seed))
}

async function verifySeed(seed: number) {
  const random = createRandom(seed)
  const runtime = createRuntime({ name: `model-${seed}` })
  const inputCount = random.integer(MIN_INPUT_COUNT, MAX_INPUT_COUNT)
  const factoryCount = random.integer(MIN_FACTORY_COUNT, MAX_FACTORY_COUNT)
  const model: ModelNode[] = []
  const dependencies: Dependency<Box>[] = []

  for (let index = 0; index < inputCount; index += 1) {
    const defaultValue = random.integer(MIN_DEFAULT_VALUE, MAX_DEFAULT_VALUE)
    model.push({ kind: "input", defaultValue })
    dependencies.push(
      runtime.defineDependency(() => ({ value: defaultValue }), {
        name: `input-${index}`,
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
    dependencies.push(
      runtime.defineDependency(
        () => ({
          value: evaluateNode(
            node,
            dependencyIndex => valueAt(dependencies, dependencyIndex, "factory dependency")().value,
          ),
        }),
        { name: `factory-${index}` },
      ),
    )
  }

  const rootReference: ReferenceScope = {
    overrides: new Map(),
  }
  const root: ScopePair = {
    actual: runtime.createScope(),
    reference: rootReference,
  }
  const level1 = createRandomScope(
    seed,
    LEVEL_ONE_SCOPE_INDEX,
    root,
    inputCount,
    dependencies,
    random,
  )
  const level2 = createRandomScope(
    seed,
    LEVEL_TWO_SCOPE_INDEX,
    level1,
    inputCount,
    dependencies,
    random,
  )
  const sibling = createRandomScope(
    seed,
    SIBLING_SCOPE_INDEX,
    root,
    inputCount,
    dependencies,
    random,
  )
  const scopes = [root, level1, level2, sibling]

  const probes = scopes.flatMap((scope, scopeIndex) =>
    model.map((_node, nodeIndex) => ({ scope, scopeIndex, nodeIndex })),
  )
  random.shuffle(probes)

  const actualValues = new Map<string, Box>()
  const references = new Map<string, ReferenceValue>()
  for (const probe of probes) {
    const key = `${probe.scopeIndex}:${probe.nodeIndex}`
    const reference = resolveReference(model, probe.nodeIndex, probe.scope.reference, new Map())
    const actual = probe.scope.actual.resolve(
      valueAt(dependencies, probe.nodeIndex, "probe dependency"),
    )
    actualValues.set(key, actual)
    references.set(key, reference)
    if (actual.value !== reference.value) {
      throw new Error(
        `seed=${seed} scope=${probe.scopeIndex} node=${probe.nodeIndex}: ` +
          `${actual.value} !== ${reference.value}`,
      )
    }
  }

  for (let scopeIndex = LEVEL_ONE_SCOPE_INDEX; scopeIndex < scopes.length; scopeIndex += 1) {
    const scope = valueAt(scopes, scopeIndex, "scope under comparison")
    if (!scope.parent) {
      throw new Error(`seed=${seed}: child scope has no parent`)
    }
    const parentIndex = scopes.indexOf(scope.parent)
    for (let nodeIndex = inputCount; nodeIndex < model.length; nodeIndex += 1) {
      const childKey = `${scopeIndex}:${nodeIndex}`
      const parentKey = `${parentIndex}:${nodeIndex}`
      const sameBindings = mapsEqual(
        mapValue(references, childKey, "child reference").bindings,
        mapValue(references, parentKey, "parent reference").bindings,
      )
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

  await level2.actual.close()
  await level1.actual.close()
  await sibling.actual.close()
  await root.actual.close()
  await runtime.dispose()
  expect(scopes).toHaveLength(SIBLING_SCOPE_INDEX + 1)
}

function createRandomScope(
  seed: number,
  scopeIndex: number,
  parent: ScopePair,
  inputCount: number,
  dependencies: readonly Dependency<Box>[],
  random: ReturnType<typeof createRandom>,
): ScopePair {
  const overrideCount = random.integer(0, Math.min(MAX_OVERRIDES_PER_SCOPE, inputCount))
  const inputs = random.distinctIntegers(overrideCount, 0, inputCount - 1)
  const overrides = new Map<number, ReferenceBinding>()
  const provisions: Provision[] = []

  for (const input of inputs) {
    const value = random.integer(MIN_OVERRIDE_VALUE, MAX_OVERRIDE_VALUE)
    overrides.set(input, {
      id: `${seed}:${scopeIndex}:${input}`,
      value,
    })
    provisions.push(provide(valueAt(dependencies, input, "overridden input"), { value }))
  }

  return {
    actual: parent.actual.createScope(provisions),
    reference: { parent: parent.reference, overrides },
    parent,
  }
}

function resolveReference(
  model: readonly ModelNode[],
  nodeIndex: number,
  scope: ReferenceScope,
  cache: Map<number, ReferenceValue>,
): ReferenceValue {
  const cached = cache.get(nodeIndex)
  if (cached) {
    return cached
  }
  const node = valueAt(model, nodeIndex, "reference model node")

  let result: ReferenceValue
  if (node.kind === "input") {
    const binding = findBinding(scope, nodeIndex) ?? {
      id: `${ROOT_SCOPE_INDEX}:${nodeIndex}`,
      value: node.defaultValue,
    }
    result = {
      value: binding.value,
      bindings: new Map([[nodeIndex, binding.id]]),
    }
  } else {
    const readValues = new Map<number, ReferenceValue>()
    const value = evaluateNode(node, dependencyIndex => {
      const dependency = resolveReference(model, dependencyIndex, scope, cache)
      readValues.set(dependencyIndex, dependency)
      return dependency.value
    })
    const bindings = new Map<number, string>()
    for (const dependency of readValues.values()) {
      for (const [input, binding] of dependency.bindings) {
        bindings.set(input, binding)
      }
    }
    result = { value, bindings }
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

function findBinding(scope: ReferenceScope, input: number): ReferenceBinding | undefined {
  for (let cursor: ReferenceScope | undefined = scope; cursor; cursor = cursor.parent) {
    const binding = cursor.overrides.get(input)
    if (binding) {
      return binding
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
