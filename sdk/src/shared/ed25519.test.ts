import { hashes, verify as verifyCofactored } from '@noble/ed25519'
import { sha512 } from '@noble/hashes/sha2.js'
import { Keypair } from '@stellar/stellar-sdk'
import { createPublicKey, randomBytes, verify as verifyOpenSsl } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { verifyStrict } from './ed25519.js'
import {
  identityKeyAndSignature,
  mixedOrderKeyAndSignature,
  nonCanonicalIdentityEncoding,
  signWithIdentityNonce,
  signWithTorsionedNonce,
  torsionedKeyAndSignature,
  withNonCanonicalScalar,
} from './ed25519.test-helpers.js'

// noble's synchronous verify needs a SHA-512 provider; set it here rather than
// relying on another import having done so.
hashes.sha512 = sha512

const MESSAGE = Buffer.from('channel commitment bytes')

/** SPKI DER prefix for a raw ed25519 public key. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** OpenSSL's verifier, used as an independent cofactorless reference. */
function verifyWithOpenSsl(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array) {
  const key = createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, publicKey]),
    format: 'der',
    type: 'spki',
  })
  return verifyOpenSsl(null, message, key, signature)
}

/** Confirms a vector satisfies the cofactored equation, so a rejection below is meaningful. */
function satisfiesCofactoredEquation(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
) {
  return verifyCofactored(signature, message, publicKey, { zip215: true })
}

/** Replacements for parts of an otherwise valid message, signature and public key. */
type SignatureOverrides = {
  message?: Uint8Array
  signature?: Uint8Array
  publicKey?: Uint8Array
}

/** `bytes` cut or zero-padded to `length`. */
function resize(bytes: Uint8Array, length: number): Buffer {
  return Buffer.concat([bytes, Buffer.alloc(length)]).subarray(0, length)
}

describe('verifyStrict', () => {
  it('accepts signatures produced by a Stellar keypair', () => {
    for (let i = 0; i < 20; i++) {
      const kp = Keypair.random()
      const message = randomBytes(1 + (i % 100))
      const signature = kp.sign(message)

      expect(verifyStrict(message, signature, kp.rawPublicKey())).toBe(true)
    }
  })

  it('accepts a signature over an empty message', () => {
    const kp = Keypair.random()
    const message = Buffer.alloc(0)

    expect(verifyStrict(message, kp.sign(message), kp.rawPublicKey())).toBe(true)
  })

  it.each<[string, (kp: Keypair) => SignatureOverrides]>([
    ['over a different message', () => ({ message: Buffer.from('other') })],
    ['by a different key', () => ({ publicKey: Keypair.random().rawPublicKey() })],
    [
      'whose bytes were altered',
      (kp) => {
        const signature = Buffer.from(kp.sign(MESSAGE))
        signature[5] ^= 0x01
        return { signature }
      },
    ],
  ])('rejects a signature %s', (_label, vector) => {
    const kp = Keypair.random()
    const {
      message = MESSAGE,
      signature = kp.sign(MESSAGE),
      publicKey = kp.rawPublicKey(),
    } = vector(kp)

    expect(verifyStrict(message, signature, publicKey)).toBe(false)
  })

  it('rejects a nonce point with an order-8 component', () => {
    const kp = Keypair.random()
    const signature = signWithTorsionedNonce(kp, MESSAGE)

    expect(satisfiesCofactoredEquation(MESSAGE, signature, kp.rawPublicKey())).toBe(true)
    expect(verifyStrict(MESSAGE, signature, kp.rawPublicKey())).toBe(false)
  })

  it('rejects a small-order nonce point', () => {
    const kp = Keypair.random()
    const signature = signWithIdentityNonce(kp, MESSAGE)

    expect(satisfiesCofactoredEquation(MESSAGE, signature, kp.rawPublicKey())).toBe(true)
    expect(verifyStrict(MESSAGE, signature, kp.rawPublicKey())).toBe(false)
  })

  it('rejects a public key with an order-8 component', () => {
    const { publicKey, signature } = torsionedKeyAndSignature(Keypair.random(), MESSAGE)

    expect(satisfiesCofactoredEquation(MESSAGE, signature, publicKey)).toBe(true)
    expect(verifyStrict(MESSAGE, signature, publicKey)).toBe(false)
  })

  it('rejects a small-order public key', () => {
    const { publicKey, signature } = identityKeyAndSignature()

    expect(satisfiesCofactoredEquation(MESSAGE, signature, publicKey)).toBe(true)
    expect(verifyStrict(MESSAGE, signature, publicKey)).toBe(false)
  })

  it('accepts a public key and nonce point whose order-8 components cancel', () => {
    const { publicKey, signature } = mixedOrderKeyAndSignature(Keypair.random(), MESSAGE)

    expect(verifyStrict(MESSAGE, signature, publicKey)).toBe(true)
  })

  it('rejects a non-canonical scalar encoding of a valid signature', () => {
    const kp = Keypair.random()
    const signature = withNonCanonicalScalar(kp.sign(MESSAGE))

    expect(verifyStrict(MESSAGE, signature, kp.rawPublicKey())).toBe(false)
  })

  it.each([
    ['a non-canonical point encoding', nonCanonicalIdentityEncoding()],
    [
      'an x = 0 point encoded with the sign bit set',
      Buffer.from('01' + '00'.repeat(30) + '80', 'hex'),
    ],
    // y = 2 has no square root for x on ed25519, so this encoding does not decode.
    ['an encoding that is not on the curve', Buffer.from('02' + '00'.repeat(31), 'hex')],
  ])('rejects %s as the public key and as the nonce point', (_label, encoding) => {
    const kp = Keypair.random()
    const signature = Buffer.from(kp.sign(MESSAGE))

    expect(verifyStrict(MESSAGE, signature, encoding)).toBe(false)
    encoding.copy(signature, 0)
    expect(verifyStrict(MESSAGE, signature, kp.rawPublicKey())).toBe(false)
  })

  it.each([
    ['a 63-byte signature', 63, 32],
    ['a 65-byte signature', 65, 32],
    ['a 31-byte public key', 64, 31],
    ['a 33-byte public key', 64, 33],
  ])('rejects %s without throwing', (_label, signatureLength, publicKeyLength) => {
    const kp = Keypair.random()
    const signature = resize(kp.sign(MESSAGE), signatureLength)
    const publicKey = resize(kp.rawPublicKey(), publicKeyLength)

    expect(verifyStrict(MESSAGE, signature, publicKey)).toBe(false)
  })

  it('agrees with OpenSSL on standard, torsioned-nonce, torsioned-key and mixed-order vectors', () => {
    for (let i = 0; i < 20; i++) {
      const kp = Keypair.random()
      const message = randomBytes(32)
      const publicKey = kp.rawPublicKey()
      const standard = kp.sign(message)
      const torsionedNonce = signWithTorsionedNonce(kp, message)
      const torsionedKey = torsionedKeyAndSignature(kp, message)
      const mixedOrder = mixedOrderKeyAndSignature(kp, message)

      expect(verifyStrict(message, standard, publicKey)).toBe(
        verifyWithOpenSsl(message, standard, publicKey),
      )
      expect(verifyStrict(message, torsionedNonce, publicKey)).toBe(
        verifyWithOpenSsl(message, torsionedNonce, publicKey),
      )
      expect(verifyStrict(message, torsionedKey.signature, torsionedKey.publicKey)).toBe(
        verifyWithOpenSsl(message, torsionedKey.signature, torsionedKey.publicKey),
      )
      expect(verifyStrict(message, mixedOrder.signature, mixedOrder.publicKey)).toBe(
        verifyWithOpenSsl(message, mixedOrder.signature, mixedOrder.publicKey),
      )
    }
  })
})
