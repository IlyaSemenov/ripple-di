# User documentation

## Site

- Write the user documentation as the VitePress site in `docs/`, which GitHub Pages publishes.
- Keep `README.md` short and link to the site.
- Add every new page to the sidebar in `docs/.vitepress/config.ts`.

## Content

- Write user documentation as a guide to using the API in plain terms: what to call and what it does, not how it is typed or implemented.
- Start each page and section from what users want to achieve in their application, such as giving each request its own transaction, rather than from a description of the package or its concepts.
  Name only a task that users really have; when none fits, state plainly what the API does instead of inventing a task for a "To …" opening.
- Open each section with a short statement of the common case and its example, and put details, alternatives, and edge cases after the example.
- Write a rule that users must follow as an instruction, such as to close an installation before installing a replacement, rather than as the check or error that enforces it.
- State a limitation, something that users cannot do, as a description, such as "A dependency of one runtime cannot be read in another one", rather than as an instruction to avoid it, unless the description loses clarity.
- Other things being equal, write the happy path as an instruction of what to do, such as "Pass the provisions to `install`", rather than as a description of the API, such as "`install` takes provisions".
  This is a preference, not a rule: keep a description wherever it reads more clearly.
- Do not restate in prose what users see in their editor's types or learn from a TypeScript or runtime error.
- Document every guarantee that users' applications rely on, such as the order in which values are cleaned up or what a failed cleanup leaves usable.
  Mention another edge case only when users of the feature need it to use the package, not merely because rare code must change for it; record other edge cases in the [architecture](architecture.md) and cover them with tests.
- Keep terms such as CellStamp, BindingStamp, provider home, and evaluation frame out of public explanations, including JSDoc.
