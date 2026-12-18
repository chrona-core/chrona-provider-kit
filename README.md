# Chrona Provider Kit

Shared provider contracts, registration and operation handling, the Pi driver, and local and remote transports for Chrona modules.

Use Bun to install the locked dependencies and check the package:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

Pi, Codex, Antigravity and Remote use the public @chrona-org/provider-kit package. Run bun run pack:provider-inputs in the matching Manifest 1 Chrona checkout, then bun run prepare:inputs in this checkout. Alternatively pass the directory containing the four verified archives to prepare:inputs. Run bun install --frozen-lockfile, bun run typecheck and bun test before packing with bun pm pack --ignore-scripts. Only semver, zod and @chrona-org/sdk are runtime package dependencies. Push `provider-kit-v<version>` to publish a new version. Run `npm-publish.yml` manually for a dry run.
