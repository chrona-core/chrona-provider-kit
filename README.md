# Chrona Provider Kit

Shared provider contracts, registration and operation handling, the Pi driver, and local and remote transports for Chrona modules.

Use Bun to install the locked dependencies and check the package:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

Pi, Codex, Antigravity and Remote build against the versioned `@chrona/provider-kit` package. Use `bun pm pack --ignore-scripts` to produce its npm tarball. An npm-compatible registry must provide the exact packages locked in `bun.lock`. For an isolated build, configure the `@chrona` and `@chrona-org` scopes in Bun to point to a local registry serving the same package bytes.
