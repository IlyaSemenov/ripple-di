# Supported versions

- Declare the minimum version of Node.js in `engines` of `package.json`, and every supported runtime in the install section of `docs/getting-started.md`.
- State the minimum TypeScript version for consumers in the same section, and pin `typescript-5` in `devDependencies`, named after its major version, to a patch release of that minor version: the package test type-checks its consumer with it and with the pinned TypeScript.
- Use only the APIs of the minimum Node.js version, or check that the runtime has a newer one before calling it: tsdown builds for that version and lowers newer syntax but not newer APIs.
- Test on the versions of `mise.toml`, and on the minimum version of Node.js only the tests of the package that run there, which a step of the test workflow selects.
