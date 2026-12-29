# pb-source

Extension repository for [Paperback](https://paperback.moe).

## Installing

1. Open **Paperback** → **Settings** → **Extensions**.
2. Choose **Add Source** / **Add Repository**.
3. Paste this URL:

   ```
   https://tayiorbeii.github.io/pb-source/0.1.0/stable/
   ```

4. Install the extensions shown (**BC** and **RCO**).

## Updating

New bundles are published automatically whenever a `<version>/stable` or
`<version>/testing` branch is pushed (e.g. `0.1.0/stable`). After a new
release is deployed, refresh the source inside Paperback to pick it up.

## Building from source

Requires Node.js 24+.

```bash
npm install
npm run tsc      # typecheck
npm run bundle   # build bundles into ./bundles
npm test         # run test suites
```

Releases are published to GitHub Pages by the
`.github/workflows/bundle-deploy.yaml` workflow; no manual steps are needed.
