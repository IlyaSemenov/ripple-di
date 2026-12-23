import "ripple-di/shared"

const errors = []
for (const path of ["./other/index.mjs", "./other/shared.mjs"]) {
  try {
    await import(path)
  } catch (error) {
    errors.push(error.message)
  }
}

console.log(JSON.stringify(errors))
