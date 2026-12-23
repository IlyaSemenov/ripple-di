// Loads `ripple-di/shared` of both copies after the main entry point of one of them.

const { ripple: library, useBase } = await import("./library/index.mjs")
await import("ripple-di/shared")
await import("./library/shared.mjs")
const application = await import("ripple-di")

let provideError
try {
  application.provide(useBase, 2)
} catch (error) {
  provideError = error.message
}

console.log(
  JSON.stringify({
    sharedExports: Object.keys(application).filter(name => application[name] === library[name]),
    provideError,
  }),
)
