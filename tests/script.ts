// Runs scripts in a standalone Bun process so tests can observe its exit status
// on an unhandled rejection.

/** Runs a module source that imports `ripple-di` from the sources and returns its exit code and stderr. */
export function runScript(source: string): { exitCode: number | null; stderr: string } {
  const result = Bun.spawnSync([process.execPath, "-e", source], {
    // The tests' tsconfig maps `ripple-di` to the sources.
    cwd: import.meta.dir,
    stdout: "ignore",
    stderr: "pipe",
  })
  return { exitCode: result.exitCode, stderr: result.stderr.toString() }
}
