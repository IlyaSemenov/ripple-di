// Measures changes in heapUsed and checks which request values survive collection.
import { setTimeout as delay } from "node:timers/promises"

import { createRuntime, memoize, provide } from "../dist/index.mjs"

import { defineChain } from "./chain.mjs"

const CHAIN_LENGTH = 10
const OPEN_SCOPE_COUNT = 10_000
const CLOSED_SCOPE_ROUNDS = 4
const CLOSED_SCOPES_PER_ROUND = 25_000
const VALUE_SCOPE_COUNT = 10_000
// Several collections separated by timer turns give the collector a chance to finish deferred work.
const COLLECTION_PASSES = 5
const COLLECTION_PAUSE_MS = 10

const collectGarbage = globalThis.Bun ? () => globalThis.Bun.gc(true) : globalThis.gc
if (!collectGarbage) {
  throw new Error("Run this script with bun or with node --expose-gc.")
}

async function measureHeap() {
  for (let pass = 0; pass < COLLECTION_PASSES; pass += 1) {
    collectGarbage()
    await delay(COLLECTION_PAUSE_MS)
  }
  return process.memoryUsage().heapUsed
}

function formatBytes(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`
}

/** Prints the average heap growth per open scope that reads the end of a chain under an override. */
async function measureOpenScope(label, selectOverridden) {
  const runtime = createRuntime()
  const chain = defineChain(runtime, CHAIN_LENGTH)
  const top = chain.at(-1)
  const overridden = selectOverridden(runtime, chain)
  top()

  const before = await measureHeap()
  const scopes = []
  for (let index = 0; index < OPEN_SCOPE_COUNT; index += 1) {
    const scope = runtime.createScope(provide(overridden, { value: index }))
    scope.resolve(top)
    scopes.push(scope)
  }
  const open = await measureHeap()
  console.log(`${label}: ${formatBytes((open - before) / OPEN_SCOPE_COUNT)} heap growth per scope`)

  await Promise.all(scopes.map(scope => scope.close()))
  await runtime.dispose()
}

/** Prints the heap growth since a baseline after each round of closed scopes. */
async function measureClosedScopes() {
  const runtime = createRuntime()
  const chain = defineChain(runtime, CHAIN_LENGTH)
  const top = chain.at(-1)
  const runRound = async () => {
    for (let index = 0; index < CLOSED_SCOPES_PER_ROUND; index += 1) {
      await runtime.withOverrides(provide(chain[0], { value: index }), () => top())
    }
  }

  // Warm up before taking the baseline.
  await runRound()
  const before = await measureHeap()
  for (let round = 1; round <= CLOSED_SCOPE_ROUNDS; round += 1) {
    await runRound()
    const closedCount = round * CLOSED_SCOPES_PER_ROUND
    const growth = (await measureHeap()) - before
    console.log(
      `heapUsed change from baseline after ${closedCount} closed scopes: ${formatBytes(growth)}`,
    )
  }
  await runtime.dispose()
}

/** Reports whether the last request and how many earlier requests survive collection. */
async function measureClosedScopeValues(label, createReader) {
  const runtime = createRuntime()
  const useRequest = runtime.defineDependency(() => ({ id: "base" }))
  const readRequest = createReader(useRequest)
  const requests = []
  for (let index = 0; index < VALUE_SCOPE_COUNT; index += 1) {
    const request = { id: index }
    requests.push(new WeakRef(request))
    await runtime.withOverrides(provide(useRequest, request), () => readRequest())
  }
  await measureHeap()
  const last = requests.at(-1).deref() ? "reachable" : "collected"
  const earlier = requests.slice(0, -1).filter(request => request.deref()).length
  console.log(
    `${label}: last value ${last}, ${earlier} of ${VALUE_SCOPE_COUNT - 1} earlier values reachable`,
  )
  // Reading after the count keeps the reader, with a memo's cache, alive through the collection.
  readRequest()
  await runtime.dispose()
}

await measureOpenScope(
  `open scope reusing a chain of ${CHAIN_LENGTH} under an unrelated override`,
  runtime => runtime.defineDependency(),
)
await measureOpenScope(
  `open scope rebuilding a chain of ${CHAIN_LENGTH}`,
  (_runtime, chain) => chain[0],
)
await measureClosedScopes()
await measureClosedScopeValues(
  "values of closed scopes read directly",
  useRequest => () => useRequest(),
)
await measureClosedScopeValues("values of closed scopes read through a memo", useRequest =>
  memoize(() => ({ request: useRequest() })),
)
