import {
  Address,
  StrKey,
  buildAuthorizationEntryPreimage,
  hash,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk'
import { verifyStrict } from './ed25519.js'
import { StellarMppError } from './errors.js'
import { getAddressCredentials } from './getAddressCredentials.js'

/**
 * Verifies the ed25519 signature(s) carried by a Soroban authorization entry's
 * address credentials against the canonical authorization payload.
 *
 * This is defense in depth. The sponsored settlement path also simulates the
 * transaction in enforce mode, which rejects an invalidly signed entry before
 * broadcast; verifying the signature here as well keeps the authorization
 * guarantee independent of the RPC's auth-mode semantics, fails fast before the
 * rebuild-and-simulate round trip, and surfaces a precise error instead of a
 * generic simulation failure. It reconstructs the same preimage `authorizeEntry`
 * signs and the network validates, and accepts only a signature the network
 * accepts, so an entry that passes here will not be rejected on-chain for a
 * bad authorization signature.
 *
 * Only stellar-account (ed25519) authorizers are supported, matching the
 * credentials the charge client emits. Source-account and contract (custom
 * `__check_auth`) authorizers cannot be verified off-chain and are rejected.
 * A caller may skip this check for the payer's own contract authorizer and rely
 * on an enforce-mode simulation instead (see the charge server's sponsored path).
 *
 * @throws {StellarMppError} If the entry is not address-signed by a stellar
 *   account, the signature payload is malformed, the signer is not the
 *   authorizing account, or any signature fails to verify.
 */
export function verifyAuthEntrySignature(
  entry: xdr.SorobanAuthorizationEntry,
  networkPassphrase: string,
): void {
  const credentials = entry.credentials
  const addressCred = getAddressCredentials(credentials)
  if (!addressCred) {
    throw new StellarMppError('Auth entry must use address credentials to verify its signature.', {
      credentialType: credentials.type,
    })
  }

  const authorizer = addressCred.address
  if (authorizer.type !== 'scAddressTypeAccount') {
    throw new StellarMppError(
      'Auth entry authorizer must be a stellar account; contract authorizers cannot be verified off-chain.',
      { addressType: authorizer.type },
    )
  }
  const authorizerPublicKey = Address.fromScAddress(authorizer).toString()

  // The SDK derives the preimage from the credential arm: the legacy
  // `sorobanCredentialsAddress` arm signs `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION`,
  // while the CAP-71 `sorobanCredentialsAddressV2` arm signs the address-bound
  // `ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS` preimage. Reusing the
  // same preimage builder as `authorizeEntry` keeps verifier and signer in
  // lockstep, so a signature over the wrong arm's preimage is rejected.
  const preimage = buildAuthorizationEntryPreimage(
    entry,
    addressCred.signatureExpirationLedger,
    networkPassphrase,
  )
  const payload = hash(preimage.toXdr())

  const signatures = parseAccountSignatures(addressCred.signature)
  if (signatures.length === 0) {
    throw new StellarMppError('Auth entry carries no signatures.')
  }

  for (const { publicKey, signature } of signatures) {
    if (publicKey !== authorizerPublicKey) {
      throw new StellarMppError(
        'Auth entry signature was produced by a key other than the authorizing account.',
        { authorizer: authorizerPublicKey, signer: publicKey },
      )
    }
    if (!verifyStrict(payload, signature, StrKey.decodeEd25519PublicKey(publicKey))) {
      throw new StellarMppError('Auth entry signature does not match the authorization payload.', {
        authorizer: authorizerPublicKey,
      })
    }
  }
}

/**
 * Decodes the `Vec<{public_key, signature}>` account-signature structure that
 * `authorizeEntry` writes into an address credential's signature field. Any
 * deviation from that shape is rejected rather than silently skipped, so a
 * malformed signature can never bypass verification.
 */
function parseAccountSignatures(
  signature: xdr.ScVal,
): Array<{ publicKey: string; signature: Buffer }> {
  // A Soroban account authorizer is satisfied by a single signature; on-chain
  // require_auth gains nothing from extras. Reject a longer vector on the raw
  // ScVal, before decoding and verifying, so a padded vector cannot amplify the
  // per-element verification work below.
  const rawEntries = signature.type === 'scvVec' ? signature.vec : null
  if (rawEntries && rawEntries.length > 1) {
    throw new StellarMppError('Auth entry must carry a single account signature.', {
      count: rawEntries.length,
    })
  }

  let decoded: unknown
  try {
    decoded = scValToNative(signature)
  } catch (error) {
    throw new StellarMppError('Auth entry signature is not valid Soroban data.', {
      details: error instanceof Error ? error.message : String(error),
    })
  }

  if (!Array.isArray(decoded)) {
    throw new StellarMppError('Auth entry signature must be a vector of account signatures.')
  }

  return decoded.map((sig) => {
    if (
      typeof sig !== 'object' ||
      sig === null ||
      !('public_key' in sig) ||
      !('signature' in sig)
    ) {
      throw new StellarMppError(
        'Auth entry signature entry must contain a public_key and a signature.',
      )
    }
    const { public_key: publicKeyBytes, signature: signatureBytes } = sig as {
      public_key: unknown
      signature: unknown
    }
    if (!(publicKeyBytes instanceof Uint8Array) || publicKeyBytes.length !== 32) {
      throw new StellarMppError('Auth entry signature has an invalid public key.')
    }
    if (!(signatureBytes instanceof Uint8Array) || signatureBytes.length !== 64) {
      throw new StellarMppError('Auth entry signature has an invalid signature length.')
    }
    return {
      publicKey: StrKey.encodeEd25519PublicKey(Buffer.from(publicKeyBytes)),
      signature: Buffer.from(signatureBytes),
    }
  })
}
