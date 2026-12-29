# Contributing

## Issues are welcome

- **Something does not work:** [open a bug report](https://github.com/scalarmind/mana-memory/issues/new/choose). The version, the exact command and its message help most.
- **You miss something:** open a feature request. Tell us what you want to do, not only the change.
- **A security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).

Everybody can read an issue. Do not paste a token or a private memory.

## Pull requests

We do not merge pull requests from outside today. We close them, and we read the idea as an issue.

There are two reasons:

- The code here is a copy that we make from our main repository. The next copy would overwrite a change that was merged here.
- The same code runs in our hosted service. To use your code there we need an agreement with you on the rights, and we have none yet.

So please describe the fault or the idea in an issue. A few lines of code in it are fine when they explain it.

## Your own version

The license lets you change the code and share your version, but not in a commercial product or service that competes with ours: [LICENSE.md](LICENSE.md).
Keep the license text and the copyright notice with it.

To run the checks after a change, with Node.js 26.15.1 or later:

```sh
npm ci && npm run check
```
