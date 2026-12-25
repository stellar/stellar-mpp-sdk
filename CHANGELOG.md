# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Accept contract (Soroban custom account, `C…`) payers in pull mode on the charge server [#115](https://github.com/stellar/stellar-mpp-sdk/pull/115)
  - A `did:pkh:stellar:{network}:C…` credential source is now valid for `type="transaction"` credentials
  - In the sponsored path, the off-chain signature check is skipped only for the payer's own contract auth entry: its `__check_auth` runs in the enforce-mode simulation the server already performs before broadcast. Any other contract authorizer is still rejected
  - Every other auth-entry check still applies: address credentials, the expiration window, no sub-invocations, and coverage of the transfer by the payer's entry
  - Push mode (`signedHash` / `hash`) still requires a stellar-account (`G…`) source, since a contract cannot sign a push credential
- Keep the latest accepted channel commitment on the server and add helpers to close the channel with it [#92](https://github.com/stellar/stellar-mpp-sdk/pull/92)
  - The commitment signature is stored next to the cumulative amount; `getLatestCommitment()` reads the pair. Records written by earlier versions have no signature until the next accepted voucher; closing such a record latches the channel and throws, and the operator supplies the signature to `close()` by hand
  - `closeWithLatestCommitment()` stops voucher acceptance and selects the pair in one atomic store update, so every voucher is either covered by the close or rejected. It reads the chain first and returns `null` without sending when a close has started and the stored amount is already withdrawn, so it is safe to call repeatedly and from several instances after any failure
  - Sends per channel are counted in the store and capped at `maxCloseSends` (default 10). Only sends the RPC accepted count: a send it refuses outright gives its slot back, so refusals cannot exhaust the cap. Past the cap the helper throws `CloseSendLimitError` and the channel stays closing for operator reconciliation; a stored counter that is not a non-negative safe integer fails closed without sending. Every RPC call on the close path is bounded by `simulationTimeoutMs`, and transaction polling by `pollTimeoutMs`, a single poll request that hangs included (charge polling shares the helper and gains the same bound); a read the close is built from that fails or times out throws `ChannelVerificationError`, so a close credential answers 402 because nothing was sent, while failures after broadcast keep the 500
  - A stored commitment record that is not an object, whose amount is not an integer string or whose signature is not 64 hex bytes is reported as malformed by `getLatestCommitment()` and `closeWithLatestCommitment()` and left unchanged, instead of being read as a legacy record; both helpers reject a missing store with a typed error before reading anything
  - `closeWithLatestCommitment()` latches the channel even when no commitment is stored, so vouchers stop as soon as a pending close is handled; a channel whose instance entry is missing on-chain, or is not a readable contract instance, is reported as an error instead of an open channel
  - The server refuses to sign a close whose simulated fee exceeds `maxFeeBumpStroops`, with or without FeeBump, and the FeeBump wrapper keeps the outer fee within that cap on every path that uses it, charge flow 6 included
  - A prepared close must carry the requested `close` arguments, and every authorization entry must be a source-account entry whose root is `close` on the configured channel with those arguments and no sub-invocations
  - `ChannelState` gains `withdrawn` and `deposited` (read from the contract's `deposited()` in one call, so a settle landing between the `balance` and `withdrawn` reads cannot overstate it), plus `closeStatusLedger`, the ledger the close status was read at
  - `CloseSendLimitError`, `TransactionFailedError`, `PollTimeoutError` and `PollMaxAttemptsError` are exported from `@stellar/mpp`
  - `closeWithLatestCommitment()` also returns `null` and sends nothing when the channel holds no funds. It logs a warning when the recipient can no longer collect the stored commitment. It does not mark the channel closed, so a retry after a top-up closes the channel
  - When the server rejects a close credential before it latches the channel, the server gives the `feeBudget` charge back. Thus the other channels of the same fee-payer key keep their budget
  - `@stellar/mpp` exports `UnrecoverableCloseError`, the base class of `CloseSendLimitError`. The two classes extend `ChannelVerificationError`. `closeWithLatestCommitment()` throws `UnrecoverableCloseError` when a retry cannot succeed until an operator repairs the stored state. The causes are a legacy record with no stored commitment, a malformed commitment record and a malformed send counter
  - `examples/channel-server.ts` closes with the latest commitment when a close starts on-chain, from a startup `getChannelState()` check and `watchChannel` events from the ledger read before it, retrying until the chain shows an empty channel (the contract accepts the close until a refund drains the balance) or the send cap is reached
  - Changed: a channel close is final. A close credential or `closeWithLatestCommitment()` call that fails leaves the channel closing instead of reopening it; vouchers are rejected as soon as the chain shows a close has started, not only once it takes effect; commitments are checked against `deposited` (balance plus withdrawn) rather than `balance`
  - Fail fast on numeric options that are not positive safe integers (`maxFeeBumpStroops`, `maxCloseSends`, `feeBudget`, poll and timeout settings) at server construction and before a close latches the channel, refuse a close helper call whose `channel` is not a contract address or whose `feePayer` has no `envelopeSigner` or an invalid signer secret before the latch, and refuse an already-wrapped FeeBump whose outer fee is above the cap, so a malformed bound cannot disable a fee cap and a call that could never sign cannot latch a close

### Changed

- Update dependencies and migrate to `@stellar/stellar-sdk` 17 [#99](https://github.com/stellar/stellar-mpp-sdk/pull/99)
  - Update `follow-redirects`, `ip-address` and `vite` to patched releases, and `vitest` to `^5.0.4`, so `pnpm audit` reports no advisories
  - Raise the `@stellar/stellar-sdk` peer dependency to `^17.2.1` (from `^16.3.0`); consumers must bump. The SDK requires Node.js 22.12.0 or later, and this package's `engines.node` moves to `>=22.23.4`, the October 2026 Node.js security release, so consumers must run a patched Node.js
- Verify channel vouchers, authorization entries and push-mode source signatures with the Soroban host's ed25519 rules, so a signature the server accepts is one the network accepts [#97](https://github.com/stellar/stellar-mpp-sdk/pull/97)
  - `@noble/ed25519` and `@noble/hashes`, already in the tree through `@stellar/stellar-sdk`, become direct dependencies
  - Update the transitive dependencies `cross-spawn` and `ws` to patched releases
- Raise the `mppx` peer dependency to `^0.13.4` (from `^0.10.1`) — consumers must bump. `mppx@0.13.4` in turn raises its `viem` peer minimum to `>=2.57.1` (the development `viem` dependency here moves to `^2.57.1` to match) and its own `zod` dependency to `^4.6.5`; this repo's `zod` dependency moves to `^4.6.5` too so a single zod copy resolves, avoiding a type mismatch in `Challenge`/`Credential` generics. No SDK source changes are needed for the bump. `mppx@0.10.1` had already raised the `viem` peer minimum to `>=2.54.0` [#78](https://github.com/stellar/stellar-mpp-sdk/pull/78). [#94](https://github.com/stellar/stellar-mpp-sdk/pull/94)
- **BREAKING:** Base each channel commitment on the lower of two values: the highest cumulative that the client signed, and the cumulative in the server challenge. The client does not use a server value above the local value [#91](https://github.com/stellar/stellar-mpp-sdk/pull/91)
  - The channel client rejects a challenge `cumulativeAmount` that is not a non-negative integer string in the i128 range, with a `StellarMppError`. Before, the client ignored this field. A server must send a valid value or omit the field
  - The client store keeps the highest signed cumulative, not the last one. The client uses the atomic `update` of the store when it is available
  - When a challenge has no `cumulativeAmount`, the client uses only its local cumulative and warns one time
- Raise the `@stellar/stellar-sdk` peer dependency to `^16.3.0` (from `^16.0.1`) — consumers must bump. Development builds track the same version [#74](https://github.com/stellar/stellar-mpp-sdk/pull/74)
- Remove the per-voucher `prepare_commitment` RPC round trip from both channel client and server. The commitment message is fully determined by the amount, channel, network and a constant domain separator, so it is now built locally: signing and verification are CPU-only, and a payer no longer needs RPC reachability to sign a voucher. A live parity test (`integration/live`) asserts the local encoding matches the deployed contract byte-for-byte, replacing the contract round trip as the drift guard. `verifyMaxConcurrent` now bounds only the on-chain state read; the client's `rpcUrl` and `simulationTimeoutMs` options are deprecated and ignored [#64](https://github.com/stellar/stellar-mpp-sdk/pull/64)
- Move Soroban RPC calls in channel credential verification (commitment-signature simulation and the on-chain state query) out of the cumulative lock, so a slow RPC no longer stalls every concurrent payer on a channel. The authoritative cumulative check and write still run under the lock. Adds a `verifyMaxConcurrent` channel server option (default 10) bounding how many verifications may hold RPC calls at once [#61](https://github.com/stellar/stellar-mpp-sdk/pull/61)
- Upgrade dependencies to the latest versions clearing the 7-day `minimumReleaseAge` soak, including the `@stellar/stellar-sdk` (`^16.0.1`, major) and `mppx` (`^0.8.1`) peer dependencies — consumers should bump both [#54](https://github.com/stellar/stellar-mpp-sdk/pull/54)

### Fixed

- Support Protocol 30 ledger headers by raising the `@stellar/stellar-sdk` peer dependency to `^17.4.0` (from `^17.2.1`); consumers must bump [#102](https://github.com/stellar/stellar-mpp-sdk/pull/102)
  - Before 17.3.0, the SDK cannot decode a ledger header whose `scpValue.ext` uses the Protocol 30 arm, so `getLatestLedger()` throws `XdrError: LedgerHeader.scpValue.ext.v: unknown enum value 3`. This breaks the charge client and server, the channel watcher and channel state reads on networks that run Protocol 30, such as testnet
  - Update `zod` to `^4.6.7`, and `body-parser`, `follow-redirects` and `qs` to patched releases, so `pnpm audit --audit-level high` passes
- Validate the channel contract address format up front and surface a typed `StellarMppError`: on the client when the server advertises a malformed address in the challenge (previously an untyped `Error` from the `Address` constructor once commitment encoding became local), and on the server at construction so a misconfigured `channel` fails fast at startup [#64](https://github.com/stellar/stellar-mpp-sdk/pull/64)
- Bump vulnerable transitive dependencies (`ip-address`, `proxy-addr`, `brace-expansion`, `qs`, `smol-toml`, `source-map-js`) to patched versions [#93](https://github.com/stellar/stellar-mpp-sdk/pull/93)
- Answer rejected charge and channel credentials with HTTP 402 and a fresh challenge again, instead of the HTTP 500 they have returned since the `mppx@0.10.1` bump. The SDK's error classes now extend `mppx`'s `PaymentError`, so the response names the rejection reason while `details` stay server-side. Settlement failures (`SettlementError`) keep a generic HTTP 500 and are logged through the configured `logger` [#83](https://github.com/stellar/stellar-mpp-sdk/pull/83)
  - Channel close failures after broadcast are now `SettlementError`s too, instead of retryable 402 verification failures
  - Charge pre-submission simulation failures answer with a fixed message; the RPC error stays in `details`
- Stamp each charge challenge with a server-generated `methodDetails.reference` nonce and `issuedAt` timestamp. Push mode now checks payment freshness against `issuedAt` and releases the challenge claim when verification fails before the payment is recorded, so the payer can retry [#80](https://github.com/stellar/stellar-mpp-sdk/pull/80)
- Accept CAP-71 `SOROBAN_CREDENTIALS_ADDRESS_V2` auth entries alongside the legacy address arm across the charge client signing loop, the sponsored-flow server checks, and off-chain signature verification. The verifier now derives the signature payload with the SDK's `buildAuthorizationEntryPreimage`, so V2 entries are checked against the address-bound preimage the network validates; delegated credentials remain rejected. The charge client gains a `useUpgradedAuth` option that asks simulation for V2 entries in sponsored flows. The `@stellar/stellar-sdk` peer minimum rises to 16.3.0, whose `simulateTransaction` accepts the `useUpgradedAuth` flag [#74](https://github.com/stellar/stellar-mpp-sdk/pull/74)

### Security

- Build the channel commitment message locally instead of via a `prepare_commitment` simulation, so signatures are always verified against the credited amount [#64](https://github.com/stellar/stellar-mpp-sdk/pull/64). That involves:
  - Deprecating the client's `rpcUrl` and `simulationTimeoutMs` options (now ignored)
  - `verifyMaxConcurrent` now bounds only the on-chain state read
- Verify channel vouchers against the `CommitmentKey` stored in the channel contract's instance storage, not only the configured `commitmentKey`. The on-chain key is read once per server and cached; a configured `commitmentKey` that differs from it rejects every voucher, so the server only accepts vouchers the contract will settle [#76](https://github.com/stellar/stellar-mpp-sdk/pull/76)
- Pin transitive development dependencies (`ip-address`, `postcss`, `brace-expansion`) via `pnpm.overrides` to clear advisories in third-party packages. All three are build- and test-time only, so the published package is unaffected [#62](https://github.com/stellar/stellar-mpp-sdk/pull/62)
  - Drop the now-redundant `form-data` and `vite` overrides — their parents' ranges already resolve to a patched version unaided

## [0.7.1]

### Added

- Add a v0.7 migration guide (`docs/migrating-to-v0.7.md`), linked from the README [#49](https://github.com/stellar/stellar-mpp-sdk/pull/49)

### Security

- Harden charge and channel payment verification against issues identified in an internal security review. Operators running charge or channel servers or clients are strongly encouraged to upgrade. Specifics are intentionally withheld for now so that deployments still on an earlier version are not put at additional risk before they can upgrade. [#52](https://github.com/stellar/stellar-mpp-sdk/pull/52)
- Update transitive dependencies (`ws`, `form-data`) to clear high-severity advisories in third-party packages [#49](https://github.com/stellar/stellar-mpp-sdk/pull/49)

### Changed

- Upgrade development dependencies to the latest versions satisfying the 7-day `minimumReleaseAge` supply-chain soak [#52](https://github.com/stellar/stellar-mpp-sdk/pull/52)
- Surface invalid inputs and simulation failures as typed `StellarMppError`s instead of untyped runtime errors [#52](https://github.com/stellar/stellar-mpp-sdk/pull/52)
- Restore the full 7-day dependency soak by dropping the temporary `esbuild` and `form-data` `minimumReleaseAgeExclude` exemptions now that both have aged past it [#50](https://github.com/stellar/stellar-mpp-sdk/pull/50)

## [0.7.0]

### Security

- Harden charge and channel payment verification ([#47](https://github.com/stellar/stellar-mpp-sdk/pull/47))
  - Add a payer-bound `signedHash` push credential (tx hash + `sourceSignature` over `"{challenge.id}:{hash}"`), verified against the key controlling the on-chain transfer's `from`.
  - Advertise accepted credential types via `methodDetails.credentialTypes` so clients detect unsupported settlement modes before paying; sponsored (`feePayer`) servers advertise pull mode only.
  - Accept only payer-authenticated push (`signedHash`) and pull (`transaction`) credentials by default; legacy unsigned `hash` push is no longer accepted unless an operator opts in with `allowUnsignedPush: true`, which logs each acceptance for migration tracking.
  - Require an atomic store (one providing `update()` compare-and-set) for both charge and channel servers, validated at construction with a clear error.
  - Channel: require explicit commitment pinning on the client, verify the simulated commitment matches the pinned channel, intended amount, network, and domain before signing, reject credentials during the on-chain close settling window, add an opt-in per-funder fee budget, and warn at startup when a fee-bump signer is configured without one.
  - Channel: document that the server store's `update()` must be a linearizable compare-and-set (a get-then-put or eventually-consistent backend is not sufficient for multi-process deployments), with single- and multi-process reference implementations.
  - Charge: document the same linearizable compare-and-set store requirement (store JSDoc and README), and strengthen the cross-process replay test to assert exactly one acceptance and one rejection.
  - Charge: deduplicate pull-mode settlements by transaction hash (shared with push mode), and warn when a fee-bump signer is configured.

### Changed

- Tighten the dependency supply chain ([#47](https://github.com/stellar/stellar-mpp-sdk/pull/47))
  - Add a 7-day `minimumReleaseAge` pnpm setting as a supply-chain guard.
  - Upgrade all dependencies to the newest versions satisfying it.
  - Tighten the `@stellar/stellar-sdk` and `mppx` peer ranges to the tested versions.

### Removed

- **BREAKING:** Remove the non-functional channel `open` MPP action ([#47](https://github.com/stellar/stellar-mpp-sdk/pull/47))
  - Drop the `open` credential action, the server-side open settlement path, and the `examples/channel-open.ts` example.
  - The one-way-channel contract is created by its constructor at deploy time and has no on-chain open entrypoint, so the MPP open path was dead code. Deploy the channel out-of-band (e.g. with the `stellar` CLI); off-chain vouchers and on-chain close are unchanged.

## [0.6.0]

### Changed

- **BREAKING:** Upgrade the `mppx` peer dependency to `^0.6.28` (from `^0.4.11`) — consumers must use mppx 0.6.x. No SDK API changes; the integration is source-compatible. Bump `zod` to `^4.4.3` (required by mppx 0.6) and add `viem` (mppx 0.6 peer) ([#46](https://github.com/stellar/stellar-mpp-sdk/pull/46))
- **BREAKING:** Require Node.js `>=22` (from `>=20`). mppx 0.6 pulls transitive dependencies (`incur`, `@scalar/openapi-types`) that require Node 22 ([#46](https://github.com/stellar/stellar-mpp-sdk/pull/46))
- Upgrade TypeScript to 6.0.3 ([#46](https://github.com/stellar/stellar-mpp-sdk/pull/46))

### Fixed

- Resolve Dependabot alerts: bump `qs` and `ip-address` (via `express-rate-limit`), and clear the transitive `ws` advisory via viem 2.50.4 ([#46](https://github.com/stellar/stellar-mpp-sdk/pull/46))

### Security

- Constrain the `viem` range to `>=2.50.4 <2.51.0 || >2.51.0`. viem 2.51.0 resolves its `ox` dependency from a non-registry `pkg.pr.new` preview tarball — a mutable, unaudited source unfit for a published SDK's lockfile. The range excludes only 2.51.0 while still allowing 2.50.x patches and future clean releases ([#46](https://github.com/stellar/stellar-mpp-sdk/pull/46))

## [0.5.1]

### Added

- End-to-End tests for the charge intent, submitting real transactions on Testnet, and making sure the flows work in combinations of push/pull and sponsorship ([#41](https://github.com/stellar/stellar-mpp-sdk/pull/41))

### Fixed

- Fix push-mode DoS via semaphore exhaustion: replace unbounded polling with single `getTransaction` lookup, add schema-level XDR size cap and hash format validation ([#44](https://github.com/stellar/stellar-mpp-sdk/pull/44))

## [0.5.0]

- Harden verification, replay protection, fix sponsored charge path, and replace SAC terminology with SEP-41 across docs, comments, and error messages ([#42](https://github.com/stellar/stellar-mpp-sdk/pull/42))

## [0.4.0]

### Changed

- **BREAKING:** Make `store` required in `channel()` server — channel security model (replay protection, cumulative tracking, post-close rejection) depends entirely on the store; add startup info log advising multi-process deployments to use atomic put-if-absent semantics [#38](https://github.com/stellar/stellar-mpp-sdk/pull/38)
- **BREAKING:** Verify SEP-41 transfer `from` address against credential source in both push and pull modes — `credential.source` (DID) is now mandatory; prevents hash-theft attacks where a third party intercepts a client's tx hash and claims the payment benefit before the legitimate client can [#38](https://github.com/stellar/stellar-mpp-sdk/pull/38)
- Nest channel server `signer` + `feeBumpSigner` into `feePayer: { envelopeSigner, feeBumpSigner? }` to match charge server convention [#34](https://github.com/stellar/stellar-mpp-sdk/pull/34)

### Added

- Optional client-side `store` to `channel()` client — persists signed cumulative and uses `max(local, server-reported)` as baseline, preventing a rogue server from resetting the client's cumulative state [#38](https://github.com/stellar/stellar-mpp-sdk/pull/38)

### Fixed

- Fix charge client so it sends a transaction with signed auth entries when the server is sponsoring transaction fees ([#37](https://github.com/stellar/stellar-mpp-sdk/pull/37))
- Fix CHANGELOG entries for v0.3.0 ([#36](https://github.com/stellar/stellar-mpp-sdk/pull/36))

## [0.3.0]

### Added

- Add [draft-stellar-charge-00](https://paymentauth.org/draft-stellar-charge-00) spec references to README, JSDoc, and charge-flow diagram; fix diagram for spec compliance [#35](https://github.com/stellar/stellar-mpp-sdk/pull/35)

### Changed

- Align fee-bump transaction handling with the spec and restructure server signer configuration (`feePayer`) to match cross-chain conventions [#33](https://github.com/stellar/stellar-mpp-sdk/pull/33)
- Nest channel server `signer` + `feeBumpSigner` into `feePayer: { envelopeSigner, feeBumpSigner? }` to match charge server convention [#34](https://github.com/stellar/stellar-mpp-sdk/pull/34)

## [0.2.1]

### Fixed

- Bump `path-to-regexp` (8.3.0 → 8.4.0), `picomatch` (4.0.3 → 4.0.4), and `yaml` (2.8.2 → 2.8.3) to address security vulnerabilities (CVE-2026-4926, CVE-2026-4923, CVE-2026-33671, CVE-2026-33672) [#28](https://github.com/stellar/stellar-mpp-sdk/pull/28)

### Changed

- Rewrote the Install section in the README to focus on npm package consumers, with peer dependency callout and subpath import examples [#29](https://github.com/stellar/stellar-mpp-sdk/pull/29)
- Add CHANGELOG and release structure for v0.2.x [#31](https://github.com/stellar/stellar-mpp-sdk/pull/31)

## [0.2.0]

### Added

- Initial release of `@stellar/mpp` — a TypeScript SDK for Stellar blockchain payment methods in the Machine Payments Protocol (MPP)
- **Charge module**: one-time on-chain SEP-41 token transfers with pull (transaction credential) and push (hash credential) modes, following the [draft-stellar-charge-00](https://paymentauth.org/draft-stellar-charge-00) specification
- **Channel module**: off-chain payment commitments via one-way payment channel contracts with batch settlement on close (session spec in progress)
- Subpath exports for selective imports (`@stellar/mpp/charge/client`, `@stellar/mpp/charge/server`, `@stellar/mpp/channel/client`, `@stellar/mpp/channel/server`, `@stellar/mpp/env`)
- Env parsing primitives for Stellar-aware configuration
- Shared utilities: fee bump wrapping, transaction polling with backoff, Soroban simulation, unit conversion, keypair resolution

[Unreleased]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.7.1...HEAD
[0.7.1]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/stellar/stellar-mpp-sdk/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/stellar/stellar-mpp-sdk/releases/tag/v0.2.0
