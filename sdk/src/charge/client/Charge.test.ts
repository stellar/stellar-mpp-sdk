import {
  Account,
  Address,
  Contract,
  Keypair,
  Memo,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  authorizeInvocation,
  buildAuthorizationEntryPreimage,
  hash,
  nativeToScVal,
  xdr,
  scValToNative,
  Transaction,
} from '@stellar/stellar-sdk'
import { Challenge } from 'mppx'
import { describe, expect, it, vi } from 'vitest'
import {
  ALL_ZEROS,
  NETWORK_PASSPHRASE,
  STELLAR_PUBNET,
  STELLAR_TESTNET,
  USDC_SAC_TESTNET,
} from '../../constants.js'
import { StellarMppError } from '../../shared/errors.js'

// ── Mocks ──────────────────────────────────────────────────────────────────
const mockGetAccount = vi.fn()
const mockPrepareTransaction = vi.fn()
const mockGetLatestLedger = vi.fn()
const mockSendTransaction = vi.fn()
const mockGetTransaction = vi.fn()
const mockSimulateTransaction = vi.fn()
const mockGetNetwork = vi.fn()

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>()
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
        this.getAccount = mockGetAccount
        this.prepareTransaction = mockPrepareTransaction
        this.getLatestLedger = mockGetLatestLedger
        this.sendTransaction = mockSendTransaction
        this.getTransaction = mockGetTransaction
        this.simulateTransaction = mockSimulateTransaction
        this.getNetwork = mockGetNetwork
      }),
    },
  }
})

const { charge } = await import('./Charge.js')

const TEST_KEYPAIR = Keypair.random()
const RECIPIENT = Keypair.random().publicKey()

function mockChallenge(overrides: Record<string, unknown> = {}) {
  return Challenge.from({
    id: `test-${crypto.randomUUID()}`,
    realm: 'localhost',
    method: 'stellar',
    intent: 'charge',
    request: {
      amount: '100000',
      currency: USDC_SAC_TESTNET,
      recipient: RECIPIENT,
      methodDetails: {
        network: 'stellar:testnet',
      },
      ...overrides,
    },
  })
}

/** The SEP-41 transfer operation the client pays with, as the SDK builds it. */
function buildTransferOp() {
  return new Contract(USDC_SAC_TESTNET).call(
    'transfer',
    new Address(TEST_KEYPAIR.publicKey()).toScVal(),
    new Address(RECIPIENT).toScVal(),
    nativeToScVal(100000n, { type: 'i128' }),
  )
}

function buildTx(source: string, op: xdr.Operation) {
  return new TransactionBuilder(new Account(source, '0'), {
    fee: '100',
    networkPassphrase: NETWORK_PASSPHRASE[STELLAR_TESTNET],
  })
    .addOperation(op)
    .setTimeout(180)
    .build()
}

function buildMockPreparedTx() {
  return buildTx(TEST_KEYPAIR.publicKey(), buildTransferOp())
}

async function buildMockPrepareTxAuthEntry() {
  const account = new Account(ALL_ZEROS, '0')
  const contract = new Contract(USDC_SAC_TESTNET)
  const transferOp = contract.call(
    'transfer',
    new Address(TEST_KEYPAIR.publicKey()).toScVal(),
    new Address(RECIPIENT).toScVal(),
    nativeToScVal(100000n, { type: 'i128' }),
  )
  const auth = await authorizeInvocation({
    signer: TEST_KEYPAIR,
    validUntilLedgerSeq: 1000,
    authV2: false,
    invocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: contract.address().toScAddress(),
          functionName: 'transfer',
          args: [
            nativeToScVal(TEST_KEYPAIR.publicKey(), { type: 'address' }),
            nativeToScVal(RECIPIENT, { type: 'address' }),
            nativeToScVal(100000n, { type: 'i128' }),
          ],
        }),
      ),
      subInvocations: [],
    }),
    networkPassphrase: NETWORK_PASSPHRASE[STELLAR_TESTNET],
  })
  transferOp.body.invokeHostFunctionOp.auth.push(auth)
  return new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: 'Test SDF Network ; September 2015',
  })
    .addOperation(transferOp)
    .setTimeout(180)
    .build()
}

const ATTACKER = Keypair.random().publicKey()
const OTHER_TOKEN = 'CAYGVE5AUQQ2XNXWOXHH5VPGRHYX4APUAOWA4VOBI3VGMOYJ2IJ6VJG5'

function transferArgs(from: string, to: string, amount: bigint) {
  return [
    nativeToScVal(from, { type: 'address' }),
    nativeToScVal(to, { type: 'address' }),
    nativeToScVal(amount, { type: 'i128' }),
  ]
}

function transferInvocation(
  contractAddress: string,
  args: xdr.ScVal[],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contractAddress).toScAddress(),
        functionName: 'transfer',
        args,
      }),
    ),
    subInvocations,
  })
}

// Builds a prepared transaction whose single transfer operation carries one
// Soroban authorization entry with the given root invocation. Used to model a
// malicious `currency` contract whose auth tree differs from the intended
// transfer the client believes it is paying.
async function buildTxWithAuthInvocation(opts: {
  source: string
  rootInvocation: xdr.SorobanAuthorizedInvocation
}) {
  const transferOp = buildTransferOp()
  const auth = await authorizeInvocation({
    signer: TEST_KEYPAIR,
    validUntilLedgerSeq: 1000,
    invocation: opts.rootInvocation,
    networkPassphrase: NETWORK_PASSPHRASE[STELLAR_TESTNET],
  })
  transferOp.body.invokeHostFunctionOp.auth.push(auth)
  return buildTx(opts.source, transferOp)
}

type CredentialArm = 'address' | 'addressV2' | 'addressWithDelegates'

// One *unsigned* auth entry for the client's transfer, under the given
// credential arm. V1 is what pre-CAP-71 RPCs return; V2 is what an RPC (or SDK)
// opted into upgraded auth returns; delegated is an arm the client cannot sign.
function unsignedAuthEntry(arm: CredentialArm) {
  const addressCredentials = new xdr.SorobanAddressCredentials({
    address: new Address(TEST_KEYPAIR.publicKey()).toScAddress(),
    nonce: xdr.Int64(1),
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  })

  let credentials: xdr.SorobanCredentials
  switch (arm) {
    case 'address':
      credentials = xdr.SorobanCredentials.sorobanCredentialsAddress(addressCredentials)
      break
    case 'addressV2':
      credentials = xdr.SorobanCredentials.sorobanCredentialsAddressV2(addressCredentials)
      break
    case 'addressWithDelegates':
      credentials = xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
        new xdr.SorobanAddressCredentialsWithDelegates({ addressCredentials, delegates: [] }),
      )
      break
  }

  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: transferInvocation(
      USDC_SAC_TESTNET,
      transferArgs(TEST_KEYPAIR.publicKey(), RECIPIENT, 100000n),
    ),
  })
}

// Mocks the sponsored pull-mode flow: `prepareTransaction` hands back the
// transfer tx carrying one unsigned auth entry for the client to sign.
function mockSponsoredPrepare(arm: CredentialArm) {
  const transferOp = buildTransferOp()
  transferOp.body.invokeHostFunctionOp.auth.push(unsignedAuthEntry(arm))

  mockGetAccount.mockResolvedValueOnce(new Account(TEST_KEYPAIR.publicKey(), '0'))
  mockPrepareTransaction.mockResolvedValueOnce(buildTx(ALL_ZEROS, transferOp))
  mockGetLatestLedger.mockResolvedValueOnce({ sequence: 50 })
}

// Mocks the same flow under `useUpgradedAuth`, where the client simulates
// directly and the unsigned entry comes back on the simulation result (which
// `assembleTransaction` then folds into the prepared tx).
function mockSponsoredSimulation(arm: 'address' | 'addressV2') {
  mockGetAccount.mockResolvedValueOnce(new Account(TEST_KEYPAIR.publicKey(), '0'))
  mockSimulateTransaction.mockResolvedValueOnce({
    _parsed: true,
    id: 'sim-1',
    latestLedger: 50,
    events: [],
    minResourceFee: '100',
    transactionData: new SorobanDataBuilder(),
    result: { auth: [unsignedAuthEntry(arm)], retval: xdr.ScVal.scvVoid() },
  })
  mockGetLatestLedger.mockResolvedValueOnce({ sequence: 50 })
}

// Runs pull mode against a sponsored (feePayer) challenge and returns the
// transaction the client put in its credential.
async function createSponsoredTx(opts: { useUpgradedAuth?: boolean } = {}) {
  const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull', ...opts })
  const credential = await method.createCredential({
    challenge: mockChallenge({
      methodDetails: { network: 'stellar:testnet', feePayer: true },
    }) as any,
    context: {} as any,
  })
  return decodeCredentialTx(credential)
}

// Decodes a `Payment <base64 token>` credential back into its JSON body.
function decodeCredential(credential: string) {
  return JSON.parse(Buffer.from(credential.replace(/^Payment\s+/, ''), 'base64').toString('utf8'))
}

// The transaction carried by a decoded `type: 'transaction'` credential.
function decodeCredentialTx(credential: string): Transaction {
  return TransactionBuilder.fromXdr(
    decodeCredential(credential).payload.transaction,
    NETWORK_PASSPHRASE[STELLAR_TESTNET],
  ) as Transaction
}

// The one auth entry the client is expected to have put on the transaction.
function soleAuthEntry(tx: Transaction) {
  const op = tx.operations[0] as Operation.InvokeHostFunction
  expect(op.auth?.length).toBe(1)
  return op.auth![0]
}

// Checks the client's signature independently of the SDK's own verifier: the
// signature must be over the preimage the network derives for the entry's arm.
function expectSignedByClient(
  entry: xdr.SorobanAuthorizationEntry,
  addressCredentials: xdr.SorobanAddressCredentials,
) {
  const [sig] = scValToNative(addressCredentials.signature) as Array<{
    public_key: Uint8Array
    signature: Uint8Array
  }>
  expect(Buffer.from(sig.public_key)).toEqual(Buffer.from(TEST_KEYPAIR.rawPublicKey()))
  const payload = hash(
    buildAuthorizationEntryPreimage(
      entry,
      addressCredentials.signatureExpirationLedger,
      NETWORK_PASSPHRASE[STELLAR_TESTNET],
    ).toXdr(),
  )
  expect(TEST_KEYPAIR.verify(payload, Buffer.from(sig.signature))).toBe(true)
}

// ── Construction tests ─────────────────────────────────────────────────────

describe('stellar client charge', () => {
  it('creates a client method with correct name and intent', () => {
    const method = charge({ keypair: TEST_KEYPAIR })
    expect(method.name).toBe('stellar')
    expect(method.intent).toBe('charge')
  })

  it('accepts secretKey parameter', () => {
    const method = charge({ secretKey: TEST_KEYPAIR.secret() })
    expect(method.name).toBe('stellar')
    expect(method.intent).toBe('charge')
  })

  it('has createCredential function', () => {
    const method = charge({ keypair: TEST_KEYPAIR })
    expect(typeof method.createCredential).toBe('function')
  })

  it('throws when neither keypair nor secretKey is provided', () => {
    expect(() => charge({} as any)).toThrow('Either keypair or secretKey must be provided')
  })
})

// ── createCredential behaviour ─────────────────────────────────────────────

describe('charge createCredential', () => {
  it('rejects push mode with server-sponsored fee (feePayer=true)', async () => {
    const method = charge({ keypair: TEST_KEYPAIR, mode: 'push' })
    const challenge = mockChallenge({
      methodDetails: { network: 'stellar:testnet', feePayer: true },
    })

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow('Push mode is not supported for server-sponsored transactions')
  })

  it('allows overriding mode via context', async () => {
    // Default mode is pull, but context can override to push
    const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
    const challenge = mockChallenge({
      methodDetails: { network: 'stellar:testnet', feePayer: true },
    })

    // Push via context + feePayer should still throw
    await expect(
      method.createCredential({
        challenge: challenge as any,
        context: { mode: 'push' } as any,
      }),
    ).rejects.toThrow('Push mode is not supported for server-sponsored transactions')
  })

  it('fires onProgress events during unsponsored pull flow', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPreparedTx()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)

    const events: unknown[] = []
    const method = charge({
      keypair: TEST_KEYPAIR,
      onProgress: (e) => events.push(e),
    })

    const challenge = mockChallenge()

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Verify progress events were emitted in order
    expect(events.length).toBeGreaterThanOrEqual(3)
    expect((events[0] as any).type).toBe('challenge')
    expect((events[0] as any).recipient).toBe(RECIPIENT)
    expect((events[1] as any).type).toBe('signing')
    expect((events[2] as any).type).toBe('signed')
    expect((events[2] as any).transaction).toBeDefined()

    // Credential should be a string (serialized)
    expect(typeof credential).toBe('string')
    expect(credential).toMatch(/^Payment\s+/)
  })

  it('produces a transaction credential in pull mode', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPreparedTx()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)

    const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
    const challenge = mockChallenge()

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Decode the credential
    const decoded = decodeCredential(credential)

    expect(decoded.payload.type).toBe('transaction')
    expect(typeof decoded.payload.transaction).toBe('string')
    expect(decoded.source).toMatch(/^did:pkh:stellar:testnet:G/)
  })

  it('produces an auth entry credential in pull mode, when sponsored', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPrepareTxAuthEntry()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)
    mockGetLatestLedger.mockResolvedValueOnce({ sequence: 50 })

    const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
    const challenge = mockChallenge({
      methodDetails: { network: 'stellar:testnet', feePayer: true },
    })

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Decode the credential and transaction
    const decoded = decodeCredential(credential)
    const tx = decodeCredentialTx(credential)
    const op = tx.operations[0] as Operation.InvokeHostFunction

    // Should still be a valid transaction payload, but an unsigned envelope
    expect(decoded.payload.type).toBe('transaction')
    expect(tx.source).toBe(ALL_ZEROS)
    expect(tx.signatures.length).toBe(0)
    expect(tx.operations.length).toBe(1)
    expect(op.type).toBe('invokeHostFunction')

    // The Operation and auth entry should be valid
    expect(op.source).toBe(undefined)
    expect(op.auth?.length).toBe(1)
    const auth = op.auth![0]
    expect(auth).toBeDefined()
    expect(auth.rootInvocation.subInvocations.length).toBe(0)

    // The address credential should be valid
    const cred = auth.credentials
    expect(cred.type).toBe('sorobanCredentialsAddress')
    expect(Address.fromScAddress(cred.address.address).toString()).toBe(TEST_KEYPAIR.publicKey())
    expect(cred.address.signature).toBeDefined()
    expect(cred.address.nonce).toBeDefined()
    expect(cred.address.signatureExpirationLedger).toBeDefined()

    // The authorized function invocation should be valid
    const func = auth.rootInvocation.function.contractFn
    expect(Address.fromScAddress(func.contractAddress).toString()).toBe(USDC_SAC_TESTNET)
    expect(func.functionName.toString()).toBe('transfer')

    // The authorized function args should be valid
    const args = func.args
    expect(args.length).toBe(3)
    expect(scValToNative(args[0])).toBe(TEST_KEYPAIR.publicKey())
    expect(scValToNative(args[1])).toBe(RECIPIENT)
    expect(scValToNative(args[2])).toBe(100000n)
  })

  it('broadcasts and produces signedHash credential with sourceSignature in push mode when server advertises signedHash', async () => {
    mockGetAccount.mockClear()
    mockPrepareTransaction.mockClear()
    mockSendTransaction.mockClear()
    mockGetTransaction.mockClear()

    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPreparedTx()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)
    mockSendTransaction.mockResolvedValueOnce({ hash: 'push-tx-hash-abc' })
    mockGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS' })

    const events: unknown[] = []
    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'push',
      onProgress: (e) => events.push(e),
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        credentialTypes: ['transaction', 'signedHash', 'hash'],
      },
    })

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Should have additional push-mode events
    const types = events.map((e: any) => e.type)
    expect(types).toContain('paying')
    expect(types).toContain('confirming')
    expect(types).toContain('paid')

    // Decode to verify signedHash payload and sourceSignature
    const decoded = decodeCredential(credential)
    expect(decoded.payload.type).toBe('signedHash')
    expect(decoded.payload.hash).toBe('push-tx-hash-abc')

    // Verify sourceSignature is a valid 64-byte (128 hex char) signature
    expect(decoded.payload.sourceSignature).toMatch(/^[0-9a-f]{128}$/i)

    // Verify the signature is correct: sign "{challenge.id}:{canonicalHash}"
    const expectedSig = Buffer.from(
      TEST_KEYPAIR.sign(Buffer.from(`${challenge.id}:push-tx-hash-abc`)),
    ).toString('hex')
    expect(decoded.payload.sourceSignature).toBe(expectedSig)
  })

  it('throws in push mode when server does NOT advertise signedHash', async () => {
    mockGetAccount.mockClear()
    mockPrepareTransaction.mockClear()
    mockSendTransaction.mockClear()
    mockGetTransaction.mockClear()

    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'push',
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        credentialTypes: ['transaction', 'hash'],
      },
    })

    // Should throw BEFORE any RPC calls (before building/broadcasting)
    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow('signedHash')

    // Verify sendTransaction was never called (fund safety check)
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('throws in push mode when credentialTypes is absent (legacy server)', async () => {
    mockGetAccount.mockClear()
    mockPrepareTransaction.mockClear()
    mockSendTransaction.mockClear()
    mockGetTransaction.mockClear()

    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'push',
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        // No credentialTypes field
      },
    })

    // Should throw BEFORE any RPC calls
    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow('signedHash')

    // Verify sendTransaction was never called
    expect(mockSendTransaction).not.toHaveBeenCalled()
  })

  it('proceeds in pull mode when credentialTypes includes transaction', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPreparedTx()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)

    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'pull',
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        credentialTypes: ['transaction', 'signedHash'],
      },
    })

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Should produce a transaction credential
    const decoded = decodeCredential(credential)
    expect(decoded.payload.type).toBe('transaction')
  })

  it('throws in pull mode when credentialTypes does NOT include transaction', async () => {
    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'pull',
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        credentialTypes: ['signedHash', 'hash'],
      },
    })

    // Should throw before signing
    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow('transaction')
  })

  it('proceeds in pull mode when credentialTypes is absent (legacy server)', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPreparedTx()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)

    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'pull',
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        // No credentialTypes: legacy servers default to supporting transaction
      },
    })

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Should produce a transaction credential (legacy behavior)
    const decoded = decodeCredential(credential)
    expect(decoded.payload.type).toBe('transaction')
  })

  it('never emits type:hash in any code path', async () => {
    // Test pull mode
    {
      const account = new Account(TEST_KEYPAIR.publicKey(), '0')
      mockGetAccount.mockResolvedValueOnce(account)
      const mockTx = buildMockPreparedTx()
      mockPrepareTransaction.mockResolvedValueOnce(await mockTx)

      const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
      const challenge = mockChallenge()

      const credential = await method.createCredential({
        challenge: challenge as any,
        context: {} as any,
      })

      const decoded = decodeCredential(credential)
      expect(decoded.payload.type).not.toBe('hash')
    }

    // Reset mocks
    mockGetAccount.mockClear()
    mockPrepareTransaction.mockClear()
    mockSendTransaction.mockClear()
    mockGetTransaction.mockClear()

    // Test push mode
    {
      const account = new Account(TEST_KEYPAIR.publicKey(), '0')
      mockGetAccount.mockResolvedValueOnce(account)
      const mockTx = buildMockPreparedTx()
      mockPrepareTransaction.mockResolvedValueOnce(await mockTx)
      mockSendTransaction.mockResolvedValueOnce({ hash: 'push-tx-hash-xyz' })
      mockGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS' })

      const method = charge({ keypair: TEST_KEYPAIR, mode: 'push' })
      const challenge = mockChallenge({
        methodDetails: {
          network: 'stellar:testnet',
          credentialTypes: ['transaction', 'signedHash'],
        },
      })

      const credential = await method.createCredential({
        challenge: challenge as any,
        context: {} as any,
      })

      const decoded = decodeCredential(credential)
      expect(decoded.payload.type).not.toBe('hash')
      expect(decoded.payload.type).toBe('signedHash')
    }
  })

  it('does not add a transaction memo in push mode (Soroban transactions cannot have memos)', async () => {
    mockGetAccount.mockClear()
    mockPrepareTransaction.mockClear()
    mockSendTransaction.mockClear()
    mockGetTransaction.mockClear()

    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)

    let capturedTransaction: any
    mockPrepareTransaction.mockImplementation((tx: any) => {
      capturedTransaction = tx
      return Promise.resolve(tx)
    })

    mockSendTransaction.mockResolvedValueOnce({ hash: 'push-tx-hash-no-memo', status: 'PENDING' })
    mockGetTransaction.mockResolvedValueOnce({ status: 'SUCCESS' })

    const method = charge({
      keypair: TEST_KEYPAIR,
      mode: 'push',
    })
    const challenge = mockChallenge({
      methodDetails: {
        network: 'stellar:testnet',
        credentialTypes: ['transaction', 'signedHash'],
      },
    })

    await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    // Verify the transaction has no memo (Soroban rejects memos)
    expect(capturedTransaction).toBeDefined()
    // TransactionBuilder uses Memo.none() by default, not undefined
    expect(capturedTransaction.memo.type).toBe('none')
  })

  // ── CAP-71 credential arms in the sponsored path ─────────────────────────

  it('signs a V1 auth entry returned by simulation over the legacy preimage', async () => {
    mockSponsoredPrepare('address')

    const entry = soleAuthEntry(await createSponsoredTx())
    const creds = entry.credentials

    expect(creds.type).toBe('sorobanCredentialsAddress')
    expectSignedByClient(entry, creds.address)
  })

  it('signs a CAP-71 V2 auth entry returned by simulation over the address-bound preimage', async () => {
    mockSponsoredPrepare('addressV2')

    const entry = soleAuthEntry(await createSponsoredTx())
    const creds = entry.credentials

    // The arm must be preserved: downgrading to V1 would produce an entry the
    // network rejects once V2 is mandatory.
    expect(creds.type).toBe('sorobanCredentialsAddressV2')
    expect(Address.fromScAddress(creds.addressV2.address).toString()).toBe(TEST_KEYPAIR.publicKey())
    expect(creds.addressV2.signatureExpirationLedger).toBeGreaterThan(50)
    expectSignedByClient(entry, creds.addressV2)
  })

  it('does not sign a delegated-credentials auth entry returned by simulation', async () => {
    mockSponsoredPrepare('addressWithDelegates')

    const creds = soleAuthEntry(await createSponsoredTx()).credentials

    expect(creds.type).toBe('sorobanCredentialsAddressWithDelegates')
    // Left exactly as simulation produced it; the server rejects this arm.
    expect(creds.addressWithDelegates.addressCredentials.signature.type).toBe('scvVoid')
  })

  // ── useUpgradedAuth ──────────────────────────────────────────────────────

  it('requests V2 auth entries from simulation when useUpgradedAuth is set', async () => {
    mockPrepareTransaction.mockClear()
    mockSimulateTransaction.mockClear()
    mockSponsoredSimulation('addressV2')

    const tx = await createSponsoredTx({ useUpgradedAuth: true })

    // The client simulates directly with the flag; prepareTransaction is bypassed.
    expect(mockPrepareTransaction).not.toHaveBeenCalled()
    expect(mockSimulateTransaction).toHaveBeenCalledTimes(1)
    expect(mockSimulateTransaction.mock.calls[0][3]).toBe(true)

    expect(tx.source).toBe(ALL_ZEROS)
    expect(tx.signatures.length).toBe(0)
    const entry = soleAuthEntry(tx)
    const creds = entry.credentials
    expect(creds.type).toBe('sorobanCredentialsAddressV2')
    expect(creds.addressV2.signatureExpirationLedger).toBeGreaterThan(50)
    expectSignedByClient(entry, creds.addressV2)
  })

  it('keeps using prepareTransaction (legacy V1 entries) when useUpgradedAuth is off', async () => {
    mockPrepareTransaction.mockClear()
    mockSimulateTransaction.mockClear()
    mockSponsoredPrepare('address')

    const creds = soleAuthEntry(await createSponsoredTx()).credentials

    expect(mockSimulateTransaction).not.toHaveBeenCalled()
    expect(mockPrepareTransaction).toHaveBeenCalledTimes(1)
    // prepareTransaction defaults useUpgradedAuth to true on stellar-sdk 17,
    // so the client must pass false explicitly to keep the legacy entries.
    expect(mockPrepareTransaction.mock.calls[0][1]).toBe(false)
    expect(creds.type).toBe('sorobanCredentialsAddress')
  })

  it('surfaces a simulation error when useUpgradedAuth is set', async () => {
    mockGetAccount.mockResolvedValueOnce(new Account(TEST_KEYPAIR.publicKey(), '0'))
    mockSimulateTransaction.mockResolvedValueOnce({
      _parsed: true,
      id: 'sim-err',
      latestLedger: 50,
      events: [],
      error: 'HostError: Error(Contract, #10)',
    })

    await expect(createSponsoredTx({ useUpgradedAuth: true })).rejects.toThrow(
      /Simulation failed: HostError/,
    )
  })

  it('refuses to sign a sponsored auth tree carrying hidden sub-invocations', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const maliciousRoot = transferInvocation(
      USDC_SAC_TESTNET,
      transferArgs(TEST_KEYPAIR.publicKey(), RECIPIENT, 100000n),
      [
        transferInvocation(
          OTHER_TOKEN,
          transferArgs(TEST_KEYPAIR.publicKey(), ATTACKER, 999999999n),
        ),
      ],
    )
    mockPrepareTransaction.mockResolvedValueOnce(
      await buildTxWithAuthInvocation({ source: ALL_ZEROS, rootInvocation: maliciousRoot }),
    )
    mockGetLatestLedger.mockResolvedValueOnce({ sequence: 50 })

    const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
    const challenge = mockChallenge({
      methodDetails: { network: 'stellar:testnet', feePayer: true },
    })

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow(/sub-invocation/i)
  })

  it('refuses to sign an unsponsored auth tree carrying hidden sub-invocations', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const maliciousRoot = transferInvocation(
      USDC_SAC_TESTNET,
      transferArgs(TEST_KEYPAIR.publicKey(), RECIPIENT, 100000n),
      [
        transferInvocation(
          OTHER_TOKEN,
          transferArgs(TEST_KEYPAIR.publicKey(), ATTACKER, 999999999n),
        ),
      ],
    )
    mockPrepareTransaction.mockResolvedValueOnce(
      await buildTxWithAuthInvocation({
        source: TEST_KEYPAIR.publicKey(),
        rootInvocation: maliciousRoot,
      }),
    )

    const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
    const challenge = mockChallenge()

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow(/sub-invocation/i)
  })

  it('refuses to sign when the authorized transfer does not match the requested payment', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    // Root invocation diverts the transfer to the attacker instead of the recipient.
    const divertedRoot = transferInvocation(
      USDC_SAC_TESTNET,
      transferArgs(TEST_KEYPAIR.publicKey(), ATTACKER, 100000n),
    )
    mockPrepareTransaction.mockResolvedValueOnce(
      await buildTxWithAuthInvocation({
        source: TEST_KEYPAIR.publicKey(),
        rootInvocation: divertedRoot,
      }),
    )

    const method = charge({ keypair: TEST_KEYPAIR, mode: 'pull' })
    const challenge = mockChallenge()

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow(/does not match the requested payment/i)
  })

  it('uses pubnet DID component for public network', async () => {
    const account = new Account(TEST_KEYPAIR.publicKey(), '0')
    mockGetAccount.mockResolvedValueOnce(account)
    const mockTx = buildMockPreparedTx()
    mockPrepareTransaction.mockResolvedValueOnce(await mockTx)

    const method = charge({ keypair: TEST_KEYPAIR })
    const challenge = mockChallenge({
      methodDetails: { network: 'stellar:pubnet' },
    })

    const credential = await method.createCredential({
      challenge: challenge as any,
      context: {} as any,
    })

    const decoded = decodeCredential(credential)
    expect(decoded.source).toMatch(/^did:pkh:stellar:pubnet:G/)
  })
})

// ── DID-PKH ─────────────────────────────────────────────────────────────

describe('DID-PKH format', () => {
  it('constructs correct DID-PKH from network and public key', () => {
    const kp = Keypair.random()
    const network = 'stellar:testnet'
    const source = `did:pkh:${network}:${kp.publicKey()}`

    expect(source).toMatch(/^did:pkh:stellar:testnet:G[A-Z0-9]{55}$/)
  })

  it('uses pubnet component for mainnet', () => {
    const kp = Keypair.random()
    const network = 'stellar:pubnet'
    const source = `did:pkh:${network}:${kp.publicKey()}`

    expect(source).toMatch(/^did:pkh:stellar:pubnet:G[A-Z0-9]{55}$/)
  })
})

describe('network validation', () => {
  it('throws on unsupported network identifier', async () => {
    const method = charge({ keypair: TEST_KEYPAIR })
    const challenge = mockChallenge({
      methodDetails: { network: 'stellar:futurenet' },
    })

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow('Unsupported Stellar network identifier: "stellar:futurenet"')
  })

  it('throws on old-style network shorthand', async () => {
    const method = charge({ keypair: TEST_KEYPAIR })
    const challenge = mockChallenge({
      methodDetails: { network: 'testnet' },
    })

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow('Unsupported Stellar network identifier: "testnet"')
  })
})

describe('network pinning', () => {
  it('warns at construction only when no network is pinned', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      charge({ keypair: TEST_KEYPAIR, network: STELLAR_TESTNET })
      expect(warnSpy).not.toHaveBeenCalled()

      charge({ keypair: TEST_KEYPAIR })
      expect(warnSpy.mock.calls).toEqual([
        [
          '[stellar:charge:client] No network pinned — ' +
            'the client signs for the network each server advertises. ' +
            "Pass network (e.g. 'stellar:testnet') to reject any other.",
        ],
      ])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it.each([
    ['advertises another network', STELLAR_TESTNET, { network: 'stellar:pubnet' }],
    ['omits the network while the pin is not the default', STELLAR_PUBNET, {}],
    [
      'advertises another network for a sponsored payment',
      STELLAR_TESTNET,
      { network: 'stellar:pubnet', feePayer: true },
    ],
  ])(
    'rejects a challenge that %s before reading chain state',
    async (_label, pin, methodDetails) => {
      mockGetAccount.mockClear()
      mockPrepareTransaction.mockClear()
      mockSimulateTransaction.mockClear()

      const method = charge({ keypair: TEST_KEYPAIR, network: pin })
      const challenge = mockChallenge({ methodDetails })

      await expect(
        method.createCredential({ challenge: challenge as any, context: {} as any }),
      ).rejects.toThrow(
        `Network mismatch: server advertised "${methodDetails.network ?? 'stellar:testnet'}" but this client is pinned to "${pin}".`,
      )
      expect(mockGetAccount).not.toHaveBeenCalled()
      expect(mockPrepareTransaction).not.toHaveBeenCalled()
      expect(mockSimulateTransaction).not.toHaveBeenCalled()
    },
  )

  it.each([STELLAR_TESTNET, STELLAR_PUBNET])(
    'signs when the advertised network matches the pin (%s)',
    async (network) => {
      mockGetAccount.mockResolvedValueOnce(new Account(TEST_KEYPAIR.publicKey(), '0'))
      mockPrepareTransaction.mockResolvedValueOnce(await buildMockPreparedTx())

      const method = charge({ keypair: TEST_KEYPAIR, network })
      const challenge = mockChallenge({ methodDetails: { network } })

      const credential = await method.createCredential({
        challenge: challenge as any,
        context: {} as any,
      })

      expect(decodeCredential(credential).source).toBe(
        `did:pkh:${network}:${TEST_KEYPAIR.publicKey()}`,
      )
    },
  )

  it.each([
    ['pinned, unsponsored', STELLAR_TESTNET, {}],
    ['pinned, sponsored', STELLAR_TESTNET, { feePayer: true }],
    ['unpinned', undefined, {}],
  ])(
    'refuses a custom rpcUrl that serves a different network (%s)',
    async (label, network, methodDetails) => {
      mockGetAccount.mockClear()
      mockGetLatestLedger.mockClear()
      mockPrepareTransaction.mockClear()
      mockGetNetwork.mockResolvedValueOnce({
        passphrase: NETWORK_PASSPHRASE[STELLAR_PUBNET],
        protocolVersion: '22',
      })

      const method = charge({
        keypair: TEST_KEYPAIR,
        network,
        rpcUrl: `https://${label.replace(/\W+/g, '-')}.example.com`,
      })
      const challenge = mockChallenge({
        methodDetails: { network: 'stellar:testnet', ...methodDetails },
      })

      await expect(
        method.createCredential({ challenge: challenge as any, context: {} as any }),
      ).rejects.toThrow('does not serve "stellar:testnet"')
      expect(mockGetAccount).not.toHaveBeenCalled()
      expect(mockGetLatestLedger).not.toHaveBeenCalled()
      expect(mockPrepareTransaction).not.toHaveBeenCalled()
    },
  )

  it('accepts a custom rpcUrl that serves the expected network', async () => {
    mockGetNetwork.mockResolvedValueOnce({
      passphrase: NETWORK_PASSPHRASE[STELLAR_TESTNET],
      protocolVersion: '22',
    })
    mockGetAccount.mockResolvedValueOnce(new Account(TEST_KEYPAIR.publicKey(), '0'))
    mockPrepareTransaction.mockResolvedValueOnce(await buildMockPreparedTx())

    const method = charge({
      keypair: TEST_KEYPAIR,
      network: STELLAR_TESTNET,
      rpcUrl: 'https://charge-match.example.com',
    })

    const credential = await method.createCredential({
      challenge: mockChallenge() as any,
      context: {} as any,
    })

    expect(decodeCredential(credential).payload.type).toBe('transaction')
  })

  it('does not query the endpoint when rpcUrl is left to the default', async () => {
    mockGetNetwork.mockClear()
    mockGetAccount.mockResolvedValueOnce(new Account(TEST_KEYPAIR.publicKey(), '0'))
    mockPrepareTransaction.mockResolvedValueOnce(await buildMockPreparedTx())

    const method = charge({ keypair: TEST_KEYPAIR, network: STELLAR_TESTNET })

    await method.createCredential({ challenge: mockChallenge() as any, context: {} as any })

    expect(mockGetNetwork).not.toHaveBeenCalled()
  })

  it('bounds the endpoint check by simulationTimeoutMs', async () => {
    mockGetNetwork.mockReturnValueOnce(new Promise(() => {}))

    const method = charge({
      keypair: TEST_KEYPAIR,
      network: STELLAR_TESTNET,
      rpcUrl: 'https://charge-hangs.example.com',
      simulationTimeoutMs: 10,
    })

    await expect(
      method.createCredential({ challenge: mockChallenge() as any, context: {} as any }),
    ).rejects.toThrow('RPC network identification timed out')
  })
})

describe('charge client amount validation', () => {
  it('rejects a counterparty amount exceeding the signed i128 maximum with a typed error', async () => {
    const method = charge({ keypair: TEST_KEYPAIR })
    const challenge = mockChallenge({ amount: (2n ** 127n).toString() })

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow(StellarMppError)
  })

  it('rejects a malformed counterparty amount with a typed error', async () => {
    const method = charge({ keypair: TEST_KEYPAIR })
    const challenge = mockChallenge({ amount: '100abc' })

    await expect(
      method.createCredential({ challenge: challenge as any, context: {} as any }),
    ).rejects.toThrow(StellarMppError)
  })
})
