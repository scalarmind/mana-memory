# Security policy

## Report a vulnerability

Do not open a public issue for a security problem.
Report it privately through GitHub private vulnerability reporting:

1. Open the **Security** tab of this repository.
2. Select **Report a vulnerability**.
3. Describe the problem, the version, and the steps that show it.

The direct address is <https://github.com/mathieubrglt/mana-memory/security/advisories/new>.

We reply in the advisory.
We publish a fix and an advisory when the fix is ready.

## Supported versions

Only the latest release gets security fixes.

## Scope

Mana Memory runs on your machine.
These problems are in scope:

- An agent reads or changes a record that its grant does not allow.
- A removed agent or a revoked token still opens the store.
- The HTTP server accepts a request without a valid bearer token.
- Mana Memory sends data from your machine, other than what judged search sends when you turn it on.

A problem that needs an attacker who already controls your user account or the store folder is out of scope.
