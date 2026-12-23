// Checks the packed package as a consumer project installs it; the `test:package` script builds it first.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { cp, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { type Consumer, createConsumer } from "npm-consumer"

import { version } from "../../package.json"

let consumer: Consumer

beforeAll(async () => {
  consumer = await createConsumer({
    fixtures: join(import.meta.dirname, "fixtures"),
  })
}, 60_000)

afterAll(() => consumer?.dispose())

// Check the pinned TypeScript version and the minimum version stated in the install section of the user documentation.
test.each(["typescript", "typescript-5"])(
  "emits declarations of the consumer and type-checks their use with %s",
  compiler => consumer.checkDeclarations({ compiler }),
  60_000,
)

test.each(["node", "bun", "deno"])(
  "runs the consumer on %s",
  async runtime => {
    const options = runtime === "deno" ? ["run", "--allow-read"] : []
    const { stdout } = await consumer.run(runtime, [...options, "main.mjs"])
    expect(JSON.parse(stdout) as unknown).toEqual({
      missingName: expect.stringMatching(/^dependency#\d+ \(main\.mjs:\d+\)$/),
      parallelUrls: ["slow", "fast"],
      memoizedUrl: "scope",
      promiseError: "AsyncFactoryError",
      markedPromise: "marked",
      streamedUrl: "stream",
      isStreamDone: true,
      generatorError: "TypeError",
      url: "default",
      closed: ["fast", "scope", "slow", "stream"],
    })
  },
  60_000,
)

describe("several copies", () => {
  const otherVersion = "0.0.0-other"

  /** Installs a copy of the package into `node_modules` of a directory in `copies/` and returns its path. */
  async function installCopy(name: string): Promise<string> {
    const installed = dirname(Bun.resolveSync("ripple-di/package.json", consumer.dir))
    const copy = join(consumer.dir, "copies", name, "node_modules/ripple-di")
    await cp(installed, copy, { recursive: true })
    return copy
  }

  /** Changes the version of a copy, which the build also inlines into the code. */
  async function changeVersion(copy: string) {
    const files = await readdir(join(copy, "dist"))
    const code = files.filter(file => file.endsWith(".mjs")).map(file => join("dist", file))
    for (const file of ["package.json", ...code]) {
      const text = await readFile(join(copy, file), "utf8")
      await writeFile(join(copy, file), text.replaceAll(`"${version}"`, `"${otherVersion}"`))
    }
  }

  /** Runs a fixture and returns the JSON that it prints. */
  async function run(runtime: string, ...args: string[]): Promise<unknown> {
    const { stdout } = await consumer.run(runtime, args)
    return JSON.parse(stdout)
  }

  const shared = { separateExports: [], overridden: 10 }
  const foreignError = expect.stringContaining('Load "ripple-di/shared" before every copy')

  beforeAll(async () => {
    await installCopy("library")
    await changeVersion(await installCopy("other"))
  })

  test.each([
    ["node", "--import"],
    ["bun", "--preload"],
  ])("share one implementation that %s %s loads", async (runtime, preload) => {
    expect(await run(runtime, preload, "ripple-di/shared", "copies/shared.mjs")).toEqual(shared)
  })

  test("stay independent without the shared entry point", async () => {
    expect(await run("node", "copies/independent.mjs")).toEqual({
      sharedExports: [],
      newGlobals: [],
      provideError: foreignError,
    })
  })

  test("do not share the implementation of a copy loaded before the shared entry point", async () => {
    expect(await run("node", "copies/late-opt-in.mjs")).toEqual({
      sharedExports: [],
      provideError: foreignError,
    })
  })

  test("reject a copy of another version", async () => {
    const error = expect.stringContaining(
      `ripple-di ${otherVersion} cannot join the shared implementation registered by ripple-di ${version}.`,
    )
    // Both the main and the shared entry point of the copy fail.
    expect(await run("node", "copies/version-mismatch.mjs")).toEqual([error, error])
  })

  test("have compatible types only in the same version", () =>
    consumer.tsc({ project: "copies/tsconfig.json" }))

  describe("in a bundle", () => {
    /** Bundles a fixture of `copies/` with the package, but without the library, and returns the path of the bundle. */
    async function bundle(name: string): Promise<string> {
      const build = await Bun.build({
        entrypoints: [join(consumer.dir, "copies", `${name}.mjs`)],
        outdir: join(consumer.dir, "copies"),
        naming: "[name].bundle.mjs",
        target: "node",
        external: ["./library/index.mjs"],
      })
      if (!build.success) throw new AggregateError(build.logs, `Failed to bundle ${name}`)
      return `copies/${name}.bundle.mjs`
    }

    test("share the implementation of the bundle that imports the shared entry point first", async () => {
      expect(await run("node", await bundle("opt-in"))).toEqual(shared)
    })

    test("share the implementation that an installed copy loads before the bundle", async () => {
      const path = await bundle("shared")
      expect(await run("node", "--import", "ripple-di/shared", path)).toEqual(shared)
    })
  })
})
