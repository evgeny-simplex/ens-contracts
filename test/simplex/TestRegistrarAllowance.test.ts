import hre from 'hardhat'
import {
  concat,
  encodeFunctionData,
  getAddress,
  labelhash,
  numberToHex,
  parseEventLogs,
  slice,
  zeroHash,
} from 'viem'
import { describe, expect, it } from 'vitest'

import {
  acceptGeneralTermsForRenewal,
  AMPLE_CREDITS,
  commitUnderGeneralTerms,
  deployNamesV2,
  MIN_DISPUTE_DAYS,
  passDisputePeriod,
  registerWithCredit,
  registration,
  signRegistration,
  sponsorOf,
  YEAR,
  YEAR_PRICE_USD,
} from './fixtures/namesV2.js'
import { DAY } from '../fixtures/constants.js'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const [ownerClient, guardianClient, registrarClient, aliceClient] =
  await connection.viem.getWalletClients()
const owner = ownerClient.account
const guardian = guardianClient.account
const registrar = registrarClient.account
const alice = aliceClient.account

async function fixture() {
  return deployNamesV2(connection, {
    owner: owner.address,
    beneficiary: guardian.address,
  })
}
const load = () => connection.networkHelpers.loadFixture(fixture)

async function sponsoredRegister(controller: any, reg: any) {
  await commitUnderGeneralTerms(connection, controller, reg, {
    account: reg.owner,
  })
  const sponsor = await sponsorOf(connection, controller)
  return registerWithCredit(connection, sponsor, reg, { account: registrar })
}

async function expectRefused(controller: any, sponsor: any, reg: any) {
  await controller.write.commit(
    [await controller.read.makeCommitment([reg])],
    { account: registrar },
  )
  await expect(
    sponsor.write.registerWithCredit(
      await signRegistration(connection, sponsor, reg),
      { account: registrar },
    ),
  ).toBeRevertedWithCustomError('InsufficientCredits')
}

/**
 * The registrar is bounded by name-years: registering or renewing a name
 * deducts a credit for each whole year of its duration, whatever the name's
 * length, its price and the ETH price.
 */
describe('registrar allowance', () => {
  it('deducts a credit for each year of a registration', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )

    await sponsoredRegister(controller, registration('twoyears', alice.address))
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      AMPLE_CREDITS - 2n,
    )

    await sponsoredRegister(
      controller,
      registration('threeyrs', alice.address, { duration: 3n * YEAR }),
    )
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      AMPLE_CREDITS - 5n,
    )
  })

  it('counts whole years, so the days before a term start cost nothing', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )

    await sponsoredRegister(
      controller,
      registration('freedays', alice.address, {
        duration: 2n * YEAR + 364n * DAY,
      }),
    )
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      AMPLE_CREDITS - 2n,
    )
  })

  it('deducts the same credits for a short name as for a long one', async () => {
    const { controller, sponsor } = await load()
    await controller.write.setMinCharLength([3], { account: owner })
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )

    let remaining = AMPLE_CREDITS
    for (const label of ['alicelongname', 'sixchr', 'fivec', 'four', 'thr']) {
      await sponsoredRegister(controller, registration(label, alice.address))
      const now = await sponsor.read.registrarCredits([registrar.address])
      expect(remaining - now, label).toBe(2n)
      remaining = now
    }
  })

  it('deducts the same credits whatever the price list and the ETH price', async () => {
    const { controller, dummyOracle, priceOracle, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )

    await dummyOracle.write.set([300000000n])
    await sponsoredRegister(controller, registration('ethmoved', alice.address))
    await priceOracle.write.setPrices([0n, []], { account: owner })
    await sponsoredRegister(controller, registration('freelist', alice.address))
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      AMPLE_CREDITS - 4n,
    )
  })

  it('refuses when the credits cannot cover every year', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits([registrar.address, 2n], {
      account: guardian,
    })

    await expectRefused(
      controller,
      sponsor,
      registration('threeyrs', alice.address, { duration: 3n * YEAR }),
    )
    await sponsoredRegister(controller, registration('twoyears', alice.address))
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(0n)
  })

  it('refuses a registrar with no credits', async () => {
    const { controller, sponsor } = await load()
    await expectRefused(controller, sponsor, registration('nocredits', alice.address))
  })

  it('refuses a grant of more credits than a uint32 holds', async () => {
    const { sponsor } = await load()
    const grant = encodeFunctionData({
      abi: sponsor.abi,
      functionName: 'setRegistrarCredits',
      args: [registrar.address, 1],
    })
    const oversized = concat([
      slice(grant, 0, 36),
      numberToHex(5000n * 10n ** 18n, { size: 32 }),
    ])
    await expect(
      guardianClient.sendTransaction({ to: sponsor.address, data: oversized }),
    ).rejects.toThrow()
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(0n)
  })

  it('records each change of the credits in an event', async () => {
    const { controller, sponsor } = await load()
    const eventArgs = async (
      hash: `0x${string}`,
      eventName: 'RegistrarCreditsSet' | 'RegistrarCreditsSpent',
    ) => {
      const { logs } = await publicClient.getTransactionReceipt({ hash })
      return parseEventLogs({ abi: sponsor.abi, eventName, logs })[0].args
    }

    const set = await sponsor.write.setRegistrarCredits(
      [registrar.address, 5n],
      { account: guardian },
    )
    expect(await eventArgs(set, 'RegistrarCreditsSet')).toEqual({
      registrar: getAddress(registrar.address),
      credits: 5n,
    })

    const spent = await sponsoredRegister(
      controller,
      registration('evented', alice.address),
    )
    expect(await eventArgs(spent, 'RegistrarCreditsSpent')).toEqual({
      registrar: getAddress(registrar.address),
      spent: 2n,
      remaining: 3n,
    })
  })

  it('renewWithCredit deducts a credit a year and extends the name', async () => {
    const { controller, baseRegistrar, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )
    await sponsoredRegister(controller, registration('renewable', alice.address))
    await passDisputePeriod(connection)
    const afterRegister = await sponsor.read.registrarCredits([
      registrar.address,
    ])

    const tokenId = BigInt(labelhash('renewable'))
    const before = await baseRegistrar.read.nameExpires([tokenId])
    await acceptGeneralTermsForRenewal(connection, controller, 'renewable', YEAR, {
      account: alice,
    })
    await sponsor.write.renewWithCredit(['renewable', YEAR, zeroHash, alice.address], {
      account: registrar,
    })

    expect(await baseRegistrar.read.nameExpires([tokenId])).toBe(before + YEAR)
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      afterRegister - 1n,
    )
  })

  it('renewWithCredit counts whole years and refuses what the credits cannot cover', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits([registrar.address, 3n], {
      account: guardian,
    })
    await sponsoredRegister(controller, registration('partyear', alice.address))
    await passDisputePeriod(connection)

    const twoYears = 2n * YEAR
    await acceptGeneralTermsForRenewal(connection, controller, 'partyear', twoYears, {
      account: alice,
    })
    await expect(
      sponsor.write.renewWithCredit(['partyear', twoYears, zeroHash, alice.address], {
        account: registrar,
      }),
    ).toBeRevertedWithCustomError('InsufficientCredits')

    const almostTwo = YEAR + 364n * DAY
    await acceptGeneralTermsForRenewal(connection, controller, 'partyear', almostTwo, {
      account: alice,
    })
    await sponsor.write.renewWithCredit(['partyear', almostTwo, zeroHash, alice.address], {
      account: registrar,
    })
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(0n)
  })

  it('registers for up to eleven years, not a second more', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )
    await sponsoredRegister(
      controller,
      registration('elevenyrs', alice.address, { duration: 11n * YEAR }),
    )
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      AMPLE_CREDITS - 11n,
    )

    const tooLong = registration('twelveyrs', alice.address, {
      duration: 11n * YEAR + 1n,
    })
    await controller.write.commit(
      [await controller.read.makeCommitment([tooLong])],
      { account: registrar },
    )
    await expect(
      sponsor.write.registerWithCredit(
        await signRegistration(connection, sponsor, tooLong),
        { account: registrar },
      ),
    ).toBeRevertedWithCustomErrorFrom(controller, 'DurationTooLong')
  })

  it('renews up to eleven years out, not further', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )
    await sponsoredRegister(controller, registration('decade', alice.address))
    await passDisputePeriod(connection)
    const longest = 9n * YEAR + MIN_DISPUTE_DAYS * DAY
    await acceptGeneralTermsForRenewal(connection, controller, 'decade', longest, {
      account: alice,
    })
    await sponsor.write.renewWithCredit(['decade', longest, zeroHash, alice.address], {
      account: registrar,
    })
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(
      AMPLE_CREDITS - 11n,
    )
    await acceptGeneralTermsForRenewal(connection, controller, 'decade', YEAR, {
      account: alice,
    })
    await expect(
      sponsor.write.renewWithCredit(['decade', YEAR, zeroHash, alice.address], {
        account: registrar,
      }),
    ).toBeRevertedWithCustomErrorFrom(controller, 'DurationTooLong')
  })

  it('the guardian can zero the credits in one transaction', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )
    await sponsor.write.setRegistrarCredits([registrar.address, 0n], {
      account: guardian,
    })
    expect(await sponsor.read.registrarCredits([registrar.address])).toBe(0n)
    await expectRefused(controller, sponsor, registration('zeroed', alice.address))
  })

  it('only the beneficiary may set them — not the owner, not anyone else', async () => {
    const { sponsor } = await load()
    await expect(
      sponsor.write.setRegistrarCredits([registrar.address, 1n], {
        account: owner,
      }),
    ).toBeRevertedWithCustomError('NotBeneficiary')
    await expect(
      sponsor.write.setRegistrarCredits([registrar.address, 1n], {
        account: alice,
      }),
    ).toBeRevertedWithCustomError('NotBeneficiary')
  })

  it('a credited registration still attaches no value to the controller', async () => {
    const { controller, sponsor } = await load()
    await sponsor.write.setRegistrarCredits(
      [registrar.address, AMPLE_CREDITS],
      { account: guardian },
    )
    await sponsoredRegister(controller, registration('freeofeth', alice.address))
    expect(await publicClient.getBalance({ address: controller.address })).toBe(
      0n,
    )
  })

  it('the payable path is unaffected and still refunds the overpayment', async () => {
    const { controller } = await load()
    await controller.write.setDirectRegistrationOpen([true], { account: owner })

    const reg = registration('payforit', alice.address)
    await commitUnderGeneralTerms(connection, controller, reg, { account: alice })
    const before = await publicClient.getBalance({ address: alice.address })
    const hash = await controller.write.register([reg], {
      account: alice,
      value: 3n * YEAR_PRICE_USD, // 1 attoUSD is 1 wei at the pinned feed
    })
    const receipt = await publicClient.getTransactionReceipt({ hash })
    const after = await publicClient.getBalance({ address: alice.address })
    expect(before - after).toBe(
      2n * YEAR_PRICE_USD + receipt.gasUsed * receipt.effectiveGasPrice,
    )
  })
})
