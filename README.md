# Chrona Provider Kit

Shared provider contracts, registration and operation handling, the Pi driver, and local and remote transports for Chrona modules.

Use Bun to install the locked dependencies and check the package:

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```

The Chrona Pi and Remote modules build against this source tree. Check out `chrona-provider-kit` alongside the module repositories when building them.
