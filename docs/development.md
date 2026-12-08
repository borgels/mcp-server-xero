# Development and releasing

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

Project layout:

| Path | Contents |
|---|---|
| `src/tools/xero.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/xero/resources.ts` | The reads and how every answer is cleaned. |
| `src/xero/changes.ts` | The changes, with the status checks before each. |
| `src/xero/client.ts` | Upstream client: OAuth, tenant header, allowed writes, rate limit, retries. |
| `src/xero/` | Policy, audit, tool annotations, value rules. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` tests and packs the tarball and attaches it to a GitHub release for the tag; `publish.yml` pushes the `vX.Y.Z` image. Publishing to npm and the MCP Registry is off until the package is on npm; the header of `.github/workflows/release.yml` says how to turn it on.

## Sources

Everything here is built from Xero's public documentation; no Xero account was used to build it, and the tests run against a fake Xero with answers shaped as documented.

- The Accounting API's OpenAPI document: <https://github.com/XeroAPI/Xero-OpenAPI> (`xero_accounting.yaml`).
- The Accounting API: <https://developer.xero.com/documentation/api/accounting/overview>.
- OAuth 2.0: <https://developer.xero.com/documentation/guides/oauth2/auth-flow>, scopes <https://developer.xero.com/documentation/guides/oauth2/scopes/>, tokens <https://developer.xero.com/documentation/best-practices/data-integrity/managing-tokens>.
- Limits: <https://developer.xero.com/documentation/guides/oauth2/limits/>.
- Idempotent requests: the `Idempotency-Key` header in the OpenAPI document.
- Developer terms: <https://developer.xero.com/xero-developer-platform-terms-conditions>.

See also [CONTRIBUTING.md](../CONTRIBUTING.md) and [NEW-SERVER.md](NEW-SERVER.md).
