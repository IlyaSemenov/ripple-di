# Benchmarks

How to time operations of the built package and measure its heap usage on Bun and Node.js.

## Running

- Run `bun run build`, because the benchmarks import the package from `dist/`.
- Check a change on both runtimes: run `bun run bench` and `bun run bench:memory` on Bun, and `node --expose-gc bench/speed.mjs` and `node --expose-gc bench/memory.mjs` on Node.js.

## Comparing results

- Build `dist/` from each revision you compare, and run the same benchmarks on both on the same machine and runtime, without competing workloads.
- Run each side at least twice, and treat a difference within the spread between repeated runs as noise.
- Change resolution, lifecycle, or memo code for performance only when a benchmark shows a meaningful difference; if no benchmark covers the case, add one first.
- When the `heapUsed` change after rounds of closed scopes keeps growing beyond the spread between repeated runs, find what retains it with a heap snapshot.
- Compare the values of closed scopes read through a memo with those read directly, separately for the last value and the number of earlier values that survive.

## Writing benchmarks

- Keep workloads deterministic and their sizes in named constants.
- Return the promise of an asynchronous case, and pass a synchronous result that nothing else uses to `do_not_optimize`, so that the engine cannot skip the work.
