// Uses two copies of the package without `ripple-di/shared`.

const globalKeys = new Set(Reflect.ownKeys(globalThis))
const application = await import("ripple-di")
const { ripple: library, useBase } = await import("./library/index.mjs")

let provideError
try {
  application.provide(useBase, 2)
} catch (error) {
  provideError = error.message
}

console.log(
  JSON.stringify({
    sharedExports: Object.keys(application).filter(name => application[name] === library[name]),
    newGlobals: Reflect.ownKeys(globalThis)
      .filter(key => !globalKeys.has(key))
      .map(String),
    provideError,
  }),
)
