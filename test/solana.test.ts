import { Keypair } from '@solana/web3.js'
import { Wallet, encodeBase58 } from 'ethers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAuthFetch, VeniceClient, VeniceError, VeniceSigner } from '../src/index'
import { decodeHeader, json, RPC_URL, secretKeyOf, setupVenice, SOLANA, USDC, verifySignIn } from './support/solana'

const BASE_KEY = Wallet.createRandom().privateKey
const CHAT = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] }
const lostAnswer = () => {
  throw new TypeError('fetch failed')
}

const connect = (secretKey: string, options = {}) => new VeniceClient(secretKey, { solanaRpcUrl: RPC_URL, ...options })

const { setTimeout: realSetTimeout } = globalThis
beforeEach(() => {
  // Skips the pauses of up to 4 seconds between attempts, but not the request timeout.
  vi.stubGlobal('setTimeout', (run: () => void, ms = 0) => realSetTimeout(run, ms > 4000 ? ms : 0))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Solana key', () => {
  const wallet = Keypair.generate()

  it.each([
    ['base58', secretKeyOf(wallet)],
    ['a solana-keygen file', JSON.stringify([...wallet.secretKey])],
  ])('reads %s', (_, key) => {
    const signer = new VeniceSigner(key)

    expect(signer.address).toBe(wallet.publicKey.toBase58())
    expect(signer.network).toBe('solana')
  })

  it('still reads a 0x key as a Base wallet', () => {
    const signer = new VeniceSigner(BASE_KEY)

    expect(signer.address).toBe(new Wallet(BASE_KEY).address)
    expect(signer.network).toBe('base')
  })

  it.each([
    ['nothing', ''],
    ['hex without 0x', BASE_KEY.slice(2)],
    ['only the private half', encodeBase58(wallet.secretKey.slice(0, 32))],
    ['only an address', wallet.publicKey.toBase58()],
    ['a short array', '[1,2,3]'],
  ])('refuses %s', (_, key) => {
    expect(() => new VeniceSigner(key)).toThrow(expect.objectContaining({ code: 'INVALID_PRIVATE_KEY' }))
  })

  it('refuses halves that do not match before anything is sent', async () => {
    const mixed = new Uint8Array([...wallet.secretKey.slice(0, 32), ...Keypair.generate().secretKey.slice(32)])

    await expect(new VeniceSigner(encodeBase58(mixed)).signIn()).rejects.toMatchObject({ code: 'INVALID_PRIVATE_KEY' })
  })
})

describe('Solana sign-in', () => {
  const RESOURCE = 'https://api.venice.ai/api/v1/models'

  it('sends a proof that verifies, with a fresh nonce each time', async () => {
    const venice = setupVenice()
    const proofs: Array<Awaited<ReturnType<typeof verifySignIn>>> = []
    venice.answer = async request => {
      proofs.push(await verifySignIn(request))
      return json({})
    }
    const authFetch = createAuthFetch(venice.secretKey)

    await authFetch(RESOURCE)
    await authFetch(RESOURCE)

    expect(proofs[0]).toEqual({
      isValid: true,
      domain: 'api.venice.ai',
      address: venice.wallet.publicKey.toBase58(),
      statement: 'Sign in to Venice AI',
      uri: RESOURCE,
      version: '1',
      chainId: SOLANA,
      type: 'ed25519',
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
      issuedAt: expect.any(String),
    })
    expect(proofs[1].isValid).toBe(true)
    expect(proofs[1].nonce).not.toBe(proofs[0].nonce)
  })

  it('asks for the balance of the Solana address', async () => {
    const venice = setupVenice()
    const urls: string[] = []
    venice.answer = request => {
      urls.push(request.url)
      return json({ data: { balanceUsd: 7 } })
    }

    await connect(venice.secretKey).getBalance()

    expect(urls).toEqual([`https://api.venice.ai/api/v1/x402/balance/${venice.wallet.publicKey.toBase58()}`])
  })
})

describe('Solana top-up', () => {
  it.each([5, 10, 12.5])('pays exactly $%d, settled by the x402 facilitator', async amount => {
    const venice = setupVenice()
    const client = connect(venice.secretKey)

    await client.topUp(amount)

    const amountInBaseUnits = amount * 1_000_000
    expect(venice.received()).toBe(BigInt(amountInBaseUnits))
    expect(client.balance).toBe(amount)
    expect(decodeHeader(venice.payments[0])).toEqual({
      x402Version: 2,
      accepted: { ...venice.offer, amount: String(amountInBaseUnits) },
      payload: { transaction: expect.any(String) },
    })
  })

  it('picks the Solana entry when Base is listed first', async () => {
    const venice = setupVenice()
    venice.accepts.unshift({ ...venice.offer, network: 'eip155:8453', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' })

    await connect(venice.secretKey).topUp(5)

    expect(venice.received()).toBe(5_000_000n)
  })

  it.each([
    ['another token', { asset: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' }],
    ['the token in another case', { asset: USDC.toLowerCase() }],
    ['devnet', { network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' }],
    ['another scheme', { scheme: 'upto' }],
    ['no fee payer', { extra: {} }],
    ['an amount that is no number', { amount: '5e6' }],
  ])('refuses an offer with %s', async (_, change) => {
    const venice = setupVenice()
    venice.accepts = [{ ...venice.offer, ...change }]

    await expect(connect(venice.secretKey).topUp(5)).rejects.toEqual(
      new VeniceError('TOP_UP_ERROR', 'Venice offered no USDC top-up on Solana'),
    )
    expect(venice.payments).toHaveLength(0)
  })

  it('refuses terms of another x402 version', async () => {
    const venice = setupVenice()
    venice.x402Version = 3

    await expect(connect(venice.secretKey).topUp(5)).rejects.toMatchObject({ code: 'TOP_UP_ERROR' })
    expect(venice.payments).toHaveLength(0)
  })

  it('never pays more than asked when the minimum is higher', async () => {
    const venice = setupVenice()
    venice.accepts = [{ ...venice.offer, amount: '20000000' }]

    await expect(connect(venice.secretKey).topUp(10)).rejects.toMatchObject({
      code: 'INVALID_AMOUNT',
      details: { minimumAmount: 20, requestedAmount: 10 },
    })
    expect(venice.payments).toHaveLength(0)
  })

  it.each([0, -5, NaN, Infinity])('refuses the amount %d', async amount => {
    const venice = setupVenice()

    await expect(connect(venice.secretKey).topUp(amount)).rejects.toMatchObject({ code: 'INVALID_AMOUNT' })
    expect(venice.payments).toHaveLength(0)
  })

  it('sends nothing when the wallet has too little USDC, and can pay later', async () => {
    const venice = setupVenice({ usdc: 9_000_000n })
    const client = connect(venice.secretKey)

    await expect(client.topUp(10)).rejects.toMatchObject({ code: 'TOP_UP_ERROR' })
    expect(venice.payments).toHaveLength(0)

    await client.topUp(5)
    expect(venice.received()).toBe(5_000_000n)
  })

  it('signs a payment only for the network of its key', async () => {
    const venice = setupVenice()
    const baseSigner = new VeniceSigner(BASE_KEY)
    const solanaSigner = new VeniceSigner(venice.secretKey)

    await expect(baseSigner.signSolanaPayment(venice.offer as never, '1')).rejects.toMatchObject({ code: 'TOP_UP_ERROR' })
    await expect(solanaSigner.signPayment({} as never, 2)).rejects.toMatchObject({ code: 'TOP_UP_ERROR' })
  })
})

describe('Solana top-up without a clear answer', () => {
  it('sends the same payment again after a lost answer and pays once', async () => {
    const venice = setupVenice()
    venice.pay = async payment => {
      const response = await venice.settle(payment)
      return venice.payments.length === 1 ? lostAnswer() : response
    }
    const client = connect(venice.secretKey)

    await client.topUp(5)

    expect(venice.payments).toHaveLength(2)
    expect(new Set(venice.payments).size).toBe(1)
    expect(venice.received()).toBe(5_000_000n)
    expect(client.balance).toBe(5)
  })

  it.each([
    ['no answer', lostAnswer],
    ['409 while settling', () => json({ error: 'PAYMENT_IN_PROGRESS' }, 409)],
    ['504', () => json({ error: 'SETTLEMENT_TIMEOUT' }, 504)],
    ['a 402 with new terms', () => json({ x402Version: 2, accepts: [] }, 402)],
    ['a 200 that confirms nothing', () => new Response('<html>')],
  ])('signs no second payment after %s', async (_, answer) => {
    const venice = setupVenice()
    venice.pay = async payment => {
      await venice.settle(payment)
      return answer()
    }
    const client = connect(venice.secretKey)

    await expect(client.topUp(5)).rejects.toMatchObject({ code: 'TOP_UP_UNCONFIRMED', details: { amount: 5 } })
    await expect(client.topUp(5)).rejects.toMatchObject({ code: 'TOP_UP_UNCONFIRMED' })

    expect(venice.payments).toHaveLength(4)
    expect(new Set(venice.payments).size).toBe(1)
    expect(venice.received()).toBe(5_000_000n)
  })

  it('does not take a refusal of the repeated payment as proof that nothing was paid', async () => {
    const venice = setupVenice()
    venice.pay = async payment => {
      if (venice.payments.length > 1) return json({ error: 'PAYMENT_VERIFICATION_FAILED' }, 400)
      await venice.settle(payment)
      return lostAnswer()
    }

    await expect(connect(venice.secretKey).topUp(5)).rejects.toMatchObject({ code: 'TOP_UP_UNCONFIRMED' })
    expect(venice.received()).toBe(5_000_000n)
  })

  it('stops waiting for an answer after timeoutMs', async () => {
    const venice = setupVenice()
    venice.pay = () => new Promise(() => {})

    await expect(connect(venice.secretKey, { timeoutMs: 20 }).topUp(5)).rejects.toMatchObject({ code: 'TOP_UP_UNCONFIRMED' })
    expect(new Set(venice.payments).size).toBe(1)
  })

  it('stops auto top-up too', async () => {
    const venice = setupVenice()
    venice.answer = () => json({}, 402)
    venice.pay = async payment => {
      await venice.settle(payment)
      return lostAnswer()
    }
    const client = connect(venice.secretKey, { autoTopUp: { enabled: true, amount: 5 } })

    await expect(client.chat(CHAT)).rejects.toMatchObject({ code: 'TOP_UP_UNCONFIRMED' })
    await expect(client.chat(CHAT)).rejects.toMatchObject({ code: 'TOP_UP_UNCONFIRMED' })
    expect(venice.received()).toBe(5_000_000n)
  })

  it.each([
    [400, 'INVALID_PAYMENT'],
    [401, 'X402_USER_NOT_ALLOWED'],
    [402, 'SETTLEMENT_FAILED'],
  ])('can pay again after a clear refusal (%d %s)', async (status, error) => {
    const venice = setupVenice()
    venice.pay = () => json({ error, message: 'refused' }, status)
    const client = connect(venice.secretKey)

    await expect(client.topUp(5)).rejects.toMatchObject({ code: 'TOP_UP_FAILED', message: 'refused', details: { status, code: error } })
    expect(venice.payments).toHaveLength(1)

    venice.pay = venice.settle
    await client.topUp(5)
    expect(venice.received()).toBe(5_000_000n)
  })

  it('makes one payment at a time', async () => {
    const venice = setupVenice()
    const client = connect(venice.secretKey)

    const results = await Promise.allSettled([client.topUp(5), client.topUp(5)])

    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    expect(results[1]).toMatchObject({ reason: { code: 'TOP_UP_IN_PROGRESS' } })
    expect(venice.received()).toBe(5_000_000n)
  })
})
