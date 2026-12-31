import { x402Facilitator } from '@x402/core/facilitator'
import { ExactSvmScheme } from '@x402/svm/exact/facilitator'
import { Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js'
import { decodeBase58, encodeBase58, getBytes, toBeHex } from 'ethers'
import { FailedTransactionMetadata, LiteSVM } from 'litesvm'
import { vi } from 'vitest'

export const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const PAY_TO = '8qUL23aSj7mDWdoLMXGHFvnVCT9wd7jXcysiekroADEL'
export const RPC_URL = 'https://rpc.test/'
const TOP_UP_URL = 'https://api.venice.ai/api/v1/x402/top-up'
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')

type SolanaAccept = {
  scheme: string
  network: string
  asset: string
  amount: string
  payTo: string
  maxTimeoutSeconds: number
  extra: Record<string, string>
}

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
export const secretKeyOf = (wallet: Keypair) => encodeBase58(wallet.secretKey)
export const decodeHeader = (header: string) => JSON.parse(Buffer.from(header, 'base64').toString('utf8'))

const decodeTransaction = (base64: string) => VersionedTransaction.deserialize(Buffer.from(base64, 'base64'))

function usdcAccountOf(owner: PublicKey): PublicKey {
  const seeds = [owner.toBytes(), TOKEN_PROGRAM.toBytes(), new PublicKey(USDC).toBytes()]
  return PublicKey.findProgramAddressSync(seeds, ATA_PROGRAM)[0]
}

/** Solana mainnet as far as a USDC payment needs it. LiteSVM runs the real token program in this process. */
function startChain() {
  const svm = new LiteSVM()

  function setTokenProgramAccount(address: PublicKey, data: Buffer) {
    const lamports = Number(svm.minimumBalanceForRentExemption(BigInt(data.length)))
    svm.setAccount(address, { data, lamports, owner: TOKEN_PROGRAM, executable: false, rentEpoch: 0 })
  }

  const mint = Buffer.alloc(82)
  mint[44] = 6 // decimals
  mint[45] = 1 // initialized
  setTokenProgramAccount(new PublicKey(USDC), mint)

  function simulate(transaction: VersionedTransaction) {
    // The fee payer signs later, and the client simulates before it has a blockhash.
    svm.withSigverify(false).withBlockhashCheck(false)
    const result = svm.simulateTransaction(transaction)
    svm.withSigverify(true).withBlockhashCheck(true)
    return result
  }

  const rpcMethods: Record<string, (param: string) => unknown> = {
    getAccountInfo: address => {
      const account = svm.getAccount(new PublicKey(address))
      return account && {
        data: [Buffer.from(account.data).toString('base64'), 'base64'],
        executable: false,
        lamports: account.lamports,
        owner: account.owner.toBase58(),
        rentEpoch: 0,
        space: account.data.length,
      }
    },
    getLatestBlockhash: () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 150 }),
    simulateTransaction: base64 => {
      const result = simulate(decodeTransaction(base64))
      const isFailed = result instanceof FailedTransactionMetadata
      return {
        err: isFailed ? { InstructionError: [1, { Custom: 1 }] } : null,
        logs: result.meta().logs(),
        unitsConsumed: Number(result.meta().computeUnitsConsumed()),
      }
    },
  }

  return {
    svm,
    simulate,
    setUsdc(owner: PublicKey, amount: bigint) {
      const data = Buffer.alloc(165)
      data.set(new PublicKey(USDC).toBytes(), 0)
      data.set(owner.toBytes(), 32)
      data.writeBigUInt64LE(amount, 64)
      data[108] = 1 // initialized
      setTokenProgramAccount(usdcAccountOf(owner), data)
    },
    usdcOf: (owner: PublicKey) => Buffer.from(svm.getAccount(usdcAccountOf(owner))!.data).readBigUInt64LE(64),
    answerRpc(body: string) {
      const { id, method, params = [] } = JSON.parse(body)
      if (!rpcMethods[method]) throw new Error(`Unexpected RPC method ${method}`)
      return json({ jsonrpc: '2.0', id, result: { context: { slot: 1 }, value: rpcMethods[method](params[0]) } })
    },
  }
}

/**
 * Stand-in for Venice's top-up route. The offer is the one Venice returned on 2026-12-31, except for the fee payer,
 * whose key only Venice has. The official x402 facilitator checks each payment and settles it on the chain above.
 */
export function setupVenice({ usdc = 20_000_000n } = {}) {
  const chain = startChain()
  const wallet = Keypair.generate()
  const feePayer = Keypair.generate()
  chain.svm.airdrop(feePayer.publicKey, 1_000_000_000n)
  chain.setUsdc(wallet.publicKey, usdc)
  chain.setUsdc(new PublicKey(PAY_TO), 0n)

  const offer: SolanaAccept = {
    scheme: 'exact',
    network: SOLANA,
    asset: USDC,
    amount: '5000000',
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2', feePayer: feePayer.publicKey.toBase58() },
  }

  const facilitator = new x402Facilitator().register(SOLANA, new ExactSvmScheme({
    getAddresses: () => [feePayer.publicKey.toBase58()],
    signTransaction: async (base64: string) => {
      const transaction = decodeTransaction(base64)
      transaction.sign([feePayer])
      return Buffer.from(transaction.serialize()).toString('base64')
    },
    simulateTransaction: async (base64: string) => {
      const result = chain.simulate(decodeTransaction(base64))
      if (result instanceof FailedTransactionMetadata) throw new Error(result.toString())
    },
    sendTransaction: async (base64: string) => {
      const transaction = decodeTransaction(base64)
      const result = chain.svm.sendTransaction(transaction)
      if (result instanceof FailedTransactionMetadata) throw new Error(result.toString())
      return encodeBase58(transaction.signatures[0])
    },
    confirmTransaction: async () => {},
  } as unknown as ConstructorParameters<typeof ExactSvmScheme>[0]))

  const venice = {
    wallet,
    secretKey: secretKeyOf(wallet),
    offer,
    /** What the 402 lists */
    x402Version: 2,
    accepts: [offer] as unknown[],
    /** Every PAYMENT-SIGNATURE header Venice received */
    payments: [] as string[],
    /** Settle a payment as Venice does. It credits the same signed payment only once. */
    settle,
    /** How Venice answers a payment */
    pay: settle as (payment: string) => Response | Promise<Response>,
    /** Answers all other API requests */
    answer: (_request: Request): Response | Promise<Response> => json({ error: 'unexpected request' }, 500),
    received: () => chain.usdcOf(new PublicKey(PAY_TO)),
  }

  const credited = new Map<string, unknown>()
  let balance = 0

  async function settle(header: string): Promise<Response> {
    if (credited.has(header)) return json(credited.get(header))
    const payment = decodeHeader(header)
    const requirements = { ...offer, amount: payment.accepted.amount } as Parameters<typeof facilitator.settle>[1]
    const verified = await facilitator.verify(payment, requirements)
    if (!verified.isValid) return json({ error: 'PAYMENT_VERIFICATION_FAILED', message: verified.invalidReason }, 400)
    const settled = await facilitator.settle(payment, requirements)
    if (!settled.success) return json({ error: 'SETTLEMENT_FAILED', message: settled.errorReason }, 402)

    const amountCredited = Number(requirements.amount) / 1e6
    balance += amountCredited
    const body = { success: true, data: { walletAddress: settled.payer, amountCredited, newBalance: balance, paymentId: 'x402-1' } }
    credited.set(header, body)
    return json(body)
  }

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.url === RPC_URL) return chain.answerRpc(await request.text())
    if (request.url !== TOP_UP_URL) return venice.answer(request)

    const payment = request.headers.get('PAYMENT-SIGNATURE')
    if (!payment) return json({ x402Version: venice.x402Version, accepts: venice.accepts }, 402)
    venice.payments.push(payment)
    const timedOut = new Promise<never>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })
    return Promise.race([venice.pay(payment), timedOut])
  })
  return venice
}

/** Check a sign-in the way Venice describes it: rebuild the message from the proof's fields and verify it. */
export async function verifySignIn(request: Request) {
  // Venice accepts both names. The client sends the first one once it uses the sign-in-with-x proof on Base too.
  const header = request.headers.get('SIGN-IN-WITH-X') ?? request.headers.get('X-Sign-In-With-X')
  const { chainId, type, signature, ...fields } = decodeHeader(header!)
  const message = [
    `${fields.domain} wants you to sign in with your Solana account:`,
    fields.address,
    '',
    fields.statement,
    '',
    `URI: ${fields.uri}`,
    `Version: ${fields.version}`,
    `Chain ID: ${chainId.split(':')[1]}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt}`,
  ].join('\n')

  const publicKey = new Uint8Array(new PublicKey(fields.address).toBytes())
  const signatureBytes = new Uint8Array(getBytes(toBeHex(decodeBase58(signature), 64)))
  const key = await crypto.subtle.importKey('raw', publicKey, 'Ed25519', false, ['verify'])
  const isValid = await crypto.subtle.verify('Ed25519', key, signatureBytes, new TextEncoder().encode(message))
  return { chainId, type, isValid, ...fields }
}
