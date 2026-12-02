/** Defines a chain in which each dependency after the first reads its predecessor. */
export function defineChain(runtime, length) {
  const chain = [runtime.defineDependency(() => ({ value: 1 }), { name: "chain-0" })]
  for (let index = 1; index < length; index += 1) {
    const previous = chain[index - 1]
    chain.push(
      runtime.defineDependency(() => ({ value: previous().value + 1 }), {
        name: `chain-${index}`,
      }),
    )
  }
  return chain
}
