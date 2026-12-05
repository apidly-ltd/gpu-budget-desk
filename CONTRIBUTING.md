# Contributing to gpu-budget-desk

Thanks for helping. Bug reports, fixes and documentation improvements are welcome.

## Report a bug

Open an issue at https://github.com/apidly-ltd/gpu-budget-desk/issues with the browser, what you did and what you saw.
Do not include API keys. Security problems go to hello@apidly.com instead; see [SECURITY.md](./SECURITY.md).

## Propose a change

Open an issue first for anything bigger than a small fix. Then fork, branch, and open a pull request.

## Checks

Run `npm test` (Node 22 or newer, no dependencies to install). The same `node --test` run is the `test` workflow and must pass.
The spend rules live in [`js/governor.js`](js/governor.js); a change to a rule needs a test in `tests/governor.test.mjs`.
Serve the page locally with `npm run serve` and open http://127.0.0.1:8080/.

More Apidly examples: https://github.com/apidly-ltd/apidly-examples. About Apidly: https://apidly.com.
