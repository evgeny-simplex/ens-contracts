import hre from 'hardhat'
import {
  concat,
  getAddress,
  keccak256,
  labelhash,
  zeroAddress,
  zeroHash,
} from 'viem'
import { describe, expect, it } from 'vitest'

import {
  acceptGeneralTermsForClaim,
  acceptGeneralTermsForRenewal,
  AMPLE_ALLOWANCE,
  commitUnderGeneralTerms,
  deployNamesV2,
  MIN_DISPUTE_DAYS,
  MIN_REGISTRATION,
  node,
  Reason,
  registration,
  signRegistration,
  TLD,
  YEAR,
  YEAR_PRICE_USD,
} from './fixtures/namesV2.js'
import { DAY } from '../fixtures/constants.js'

const MAX_DISPUTE_DAYS = 120n
const KEY = 'simplex.contact'
const EXACT = { gas: 5_000_000n }

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const testClient = await connection.viem.getTestClient()
const [
  ownerClient,
  guardianClient,
  registrarClient,
  aliceClient,
  bobClient,
  carolClient,
] = await connection.viem.getWalletClients()
const owner = ownerClient.account
const guardian = guardianClient.account
const registrar = registrarClient.account
const alice = aliceClient.account
const bob = bobClient.account
const carol = carolClient.account
type Account = typeof alice

async function fixture() {
  const f = await deployNamesV2(connection, {
    owner: owner.address,
    beneficiary: guardian.address,
  })
  await f.sponsor.write.setRegistrarAllowance(
    [registrar.address, AMPLE_ALLOWANCE],
    { account: guardian },
  )
  await f.controller.write.setDirectRegistrationOpen([true], { account: owner })
  return f
}
const load = () => connection.networkHelpers.loadFixture(fixture)
type Fixture = Awaited<ReturnType<typeof fixture>>

const id = (label: string) => BigInt(labelhash(label))

async function timeOf(hash: `0x${string}`) {
  const { blockNumber } = await publicClient.waitForTransactionReceipt({ hash })
  return (await publicClient.getBlock({ blockNumber })).timestamp
}

const exactly = (timestamp: bigint) =>
  testClient.setNextBlockTimestamp({ timestamp })

async function sponsored(
  f: Fixture,
  label: string,
  {
    holder = alice,
    days = MIN_DISPUTE_DAYS,
    resolver = zeroAddress,
  }: Partial<{ holder: Account; days: bigint; resolver: `0x${string}` }> = {},
) {
  const reg = registration(label, holder.address, { resolver })
  await commitUnderGeneralTerms(connection, f.controller, reg, {
    account: holder,
  })
  const hash = await f.sponsor.write.registerWithCredit(
    await signRegistration(connection, f.sponsor, reg, { disputeDays: days }),
    { account: registrar },
  )
  return (await timeOf(hash)) + days * DAY
}

async function paid(f: Fixture, label: string, holder: Account = alice) {
  const reg = registration(label, holder.address)
  await commitUnderGeneralTerms(connection, f.controller, reg, {
    account: holder,
  })
  const hash = await f.controller.write.register([reg], {
    account: holder,
    value: 2n * YEAR_PRICE_USD,
  })
  return (await timeOf(hash)) + MIN_DISPUTE_DAYS * DAY
}

const REGISTRATIONS = [
  ['sponsored', sponsored],
  ['paid', paid],
] as const

const unregister = (
  f: Fixture,
  label: string,
  until: bigint,
  account: Account = guardian,
  options = {},
) => f.controller.write.unregister([label, until], { account, ...options })

async function withSubname(f: Fixture, label: string) {
  await f.ens.write.setApprovalForAll([f.subnameRegistrar.address, true], {
    account: alice,
  })
  await f.subnameRegistrar.write.createSubname([node(label), 'pay'], {
    account: alice,
  })
  return BigInt(keccak256(concat([node(label), labelhash('pay')])))
}

describe('dispute period', () => {
  describe('registration', () => {
    it('stores the end of a sponsored registration of 14 to 120 days', async () => {
      const f = await load()
      for (const [label, days] of [
        ['fourteendays', MIN_DISPUTE_DAYS],
        ['hundredtwenty', MAX_DISPUTE_DAYS],
      ] as const) {
        const until = await sponsored(f, label, { days })
        expect(await f.baseRegistrar.read.disputeUntil([id(label)])).toBe(until)
      }
      expect(await f.controller.read.MIN_DISPUTE_DAYS()).toBe(MIN_DISPUTE_DAYS)
      expect(await f.controller.read.MAX_DISPUTE_DAYS()).toBe(MAX_DISPUTE_DAYS)
    })

    it('reverts DisputeDaysOutOfRange below 14 and above 120 days', async () => {
      const f = await load()
      for (const [label, days] of [
        ['thirteendays', MIN_DISPUTE_DAYS - 1n],
        ['zerodaysname', 0n],
        ['toomanydays', MAX_DISPUTE_DAYS + 1n],
      ] as const) {
        const reg = registration(label, alice.address)
        await commitUnderGeneralTerms(connection, f.controller, reg, {
          account: alice,
        })
        await expect(
          f.sponsor.write.registerWithCredit(
            await signRegistration(connection, f.sponsor, reg, {
              disputeDays: days,
            }),
            { account: registrar },
          ),
        ).toBeRevertedWithCustomErrorFrom(f.controller, 'DisputeDaysOutOfRange')
      }
    })

    it('binds the dispute days in RegisterName', async () => {
      const f = await load()
      const reg = registration('signeddays', alice.address)
      await commitUnderGeneralTerms(connection, f.controller, reg, {
        account: alice,
      })
      const [, days, nonce, deadline, sig] = await signRegistration(
        connection,
        f.sponsor,
        reg,
        { disputeDays: MAX_DISPUTE_DAYS },
      )
      await expect(
        f.sponsor.write.registerWithCredit(
          [reg, MIN_DISPUTE_DAYS, nonce, deadline, sig],
          { account: registrar },
        ),
      ).toBeRevertedWithCustomError('InvalidSignature')
      await f.sponsor.write.registerWithCredit([reg, days, nonce, deadline, sig], {
        account: registrar,
      })
    })

    it('stores the end of a payable registration 14 days after its block', async () => {
      const f = await load()
      const until = await paid(f, 'paidineth')
      expect(await f.baseRegistrar.read.disputeUntil([id('paidineth')])).toBe(until)
    })

    it('gives registerReserved no dispute period', async () => {
      const f = await load()
      await f.namePolicy.write.addReservedNames(
        [['brandname'], Reason.Trademark],
        { account: guardian },
      )
      await f.namePolicy.write.registerReserved(
        ['brandname', bob.address, MIN_REGISTRATION],
        { account: owner },
      )
      expect(await f.baseRegistrar.read.disputeUntil([id('brandname')])).toBe(0n)
      await expect(unregister(f, 'brandname', 0n)).toBeRevertedWithCustomErrorFrom(
        f.baseRegistrar,
        'DisputePeriodOver',
      )
    })
  })

  describe('unregistration', () => {
    it('is made by the guardian or the admin before the end of the dispute period of a sponsored or a paid registration', async () => {
      const f = await load()
      const byGuardian = await sponsored(f, 'byguardian')
      const byAdmin = await sponsored(f, 'byadmin')
      for (const account of [registrar, alice, carol])
        await expect(
          unregister(f, 'byguardian', byGuardian, account),
        ).toBeRevertedWithCustomError('NotOwnerOrBeneficiary')
      await unregister(f, 'byguardian', byGuardian, guardian)
      await unregister(f, 'byadmin', byAdmin, owner)
      for (const label of ['byguardian', 'byadmin'])
        expect(await f.baseRegistrar.read.nameExpires([id(label)])).toBe(0n)
      for (const [path, register] of REGISTRATIONS) {
        const lastSecond = await register(f, `${path}lastsecond`)
        const atEnd = await register(f, `${path}atitsend`)
        await exactly(lastSecond - 1n)
        await unregister(f, `${path}lastsecond`, lastSecond, guardian, EXACT)
        await exactly(atEnd)
        await expect(
          unregister(f, `${path}atitsend`, atEnd, guardian, EXACT),
        ).toBeRevertedWithCustomErrorFrom(f.baseRegistrar, 'DisputePeriodOver')
        expect(await f.baseRegistrar.read.nameExpires([id(`${path}lastsecond`)])).toBe(0n)
        expect(await f.baseRegistrar.read.ownerOf([id(`${path}atitsend`)])).toBe(
          getAddress(alice.address),
        )
      }
    })

    it('leaves the payment of an ended paid registration in the controller', async () => {
      const f = await load()
      const until = await paid(f, 'refunded')
      const balance = await publicClient.getBalance({ address: f.controller.address })
      expect(balance).toBeGreaterThan(0n)
      await unregister(f, 'refunded', until)
      expect(await publicClient.getBalance({ address: f.controller.address })).toBe(balance)
    })

    it('ends the registration, its records and its subnames at once', async () => {
      const f = await load()
      const until = await sponsored(f, 'disputed', { resolver: f.resolver.address })
      await f.resolver.write.setText([node('disputed'), KEY, 'https://smp/alice'], {
        account: alice,
      })
      const sub = await withSubname(f, 'disputed')
      await expect(unregister(f, 'disputed', until))
        .toEmitEventFrom(f.baseRegistrar, 'NameUnregistered')
        .withArgs({ id: id('disputed') })
      expect(await f.baseRegistrar.read.nameExpires([id('disputed')])).toBe(0n)
      expect(await f.baseRegistrar.read.disputeUntil([id('disputed')])).toBe(0n)
      expect(await f.baseRegistrar.read.available([id('disputed')])).toBe(true)
      expect(await f.controller.read.available(['disputed'])).toBe(true)
      await expect(
        f.baseRegistrar.read.ownerOf([id('disputed')]),
      ).toBeRevertedWithoutReason()
      expect(await f.ens.read.owner([node('disputed')])).toBe(zeroAddress)
      expect(await f.ens.read.resolver([node('disputed')])).toBe(zeroAddress)
      expect(await f.resolver.read.text([node('disputed'), KEY])).toBe('')
      expect(await f.subnameRegistrar.read.ownerOf([sub])).toBe(zeroAddress)
      expect(await f.subnameRegistrar.read.expiryOf([node('disputed')])).toBe(0n)
      await f.subnameRegistrar.write.purge([node('disputed'), [labelhash('pay')]], {
        account: carol,
      })
      expect(
        await f.subnameRegistrar.read.childrenLength([node('disputed')]),
      ).toBe(0n)
      await expect(
        f.resolver.write.setText([node('disputed'), KEY, 'https://smp/again'], {
          account: alice,
        }),
      ).toBeRevertedWithoutReason()
      await expect(unregister(f, 'disputed', until)).toBeRevertedWithCustomErrorFrom(
        f.baseRegistrar,
        'DisputeUntilMismatch',
      )
      await expect(unregister(f, 'disputed', 0n)).toBeRevertedWithCustomErrorFrom(
        f.baseRegistrar,
        'DisputePeriodOver',
      )
    })

    it('refuses a claim and a renewal of an unregistered name', async () => {
      const f = await load()
      const until = await sponsored(f, 'nomoreclaim')
      await f.baseRegistrar.write.approve([bob.address, id('nomoreclaim')], {
        account: alice,
      })
      await acceptGeneralTermsForClaim(
        connection,
        f.baseRegistrar,
        id('nomoreclaim'),
        alice.address,
        { account: bob },
      )
      await unregister(f, 'nomoreclaim', until)
      await expect(
        f.baseRegistrar.write.transferFrom(
          [alice.address, bob.address, id('nomoreclaim')],
          { account: bob },
        ),
      ).toBeRevertedWithoutReason()
      await acceptGeneralTermsForRenewal(connection, f.controller, 'nomoreclaim', YEAR, {
        account: alice,
      })
      await expect(
        f.controller.write.renew(['nomoreclaim', YEAR, zeroHash], {
          account: alice,
          value: YEAR_PRICE_USD,
        }),
      ).toBeRevertedWithoutReason()
    })

    it('lets anyone register the name again at once, without the old subnames and records', async () => {
      const f = await load()
      const until = await sponsored(f, 'freedname', { resolver: f.resolver.address })
      await f.resolver.write.setText([node('freedname'), KEY, 'https://smp/alice'], {
        account: alice,
      })
      const sub = await withSubname(f, 'freedname')
      await unregister(f, 'freedname', until)
      const paidUntil = await paid(f, 'freedname', bob)
      expect(await f.baseRegistrar.read.ownerOf([id('freedname')])).toBe(
        getAddress(bob.address),
      )
      expect(await f.baseRegistrar.read.balanceOf([alice.address])).toBe(0n)
      expect(await f.baseRegistrar.read.disputeUntil([id('freedname')])).toBe(paidUntil)
      expect(await f.subnameRegistrar.read.ownerOf([sub])).toBe(zeroAddress)
      expect(await f.resolver.read.text([node('freedname'), KEY])).toBe('')
    })

    it('lets the guardian reserve a general name that is skipped before', async () => {
      const f = await load()
      const until = await sponsored(f, 'heldback')
      const reserve = () =>
        f.namePolicy.write.addReservedNames([['heldback'], Reason.Trademark], {
          account: guardian,
        })
      await expect(reserve())
        .toEmitEvent('ReservedNameSkipped')
        .withArgs({ name: 'heldback' })
      await unregister(f, 'heldback', until)
      await expect(reserve())
        .toEmitEvent('ReservedNameAdded')
        .withArgs({ name: 'heldback', reason: Reason.Trademark })
      expect(await f.controller.read.available(['heldback'])).toBe(false)
    })

    it('writes a new dispute end at a sponsored registration after an unregistration', async () => {
      const f = await load()
      await unregister(f, 'secondsale', await sponsored(f, 'secondsale'))
      const until = await sponsored(f, 'secondsale', {
        holder: bob,
        days: MAX_DISPUTE_DAYS,
      })
      expect(await f.baseRegistrar.read.disputeUntil([id('secondsale')])).toBe(until)
    })

    it('refuses an unregistration prepared for an earlier registration of the name', async () => {
      const f = await load()
      const first = await sponsored(f, 'resold')
      await unregister(f, 'resold', first)
      const second = await sponsored(f, 'resold', { holder: bob })
      await expect(
        unregister(f, 'resold', first),
      ).toBeRevertedWithCustomErrorFrom(f.baseRegistrar, 'DisputeUntilMismatch')
      expect(await f.baseRegistrar.read.ownerOf([id('resold')])).toBe(
        getAddress(bob.address),
      )
      await unregister(f, 'resold', second)
      expect(await f.baseRegistrar.read.nameExpires([id('resold')])).toBe(0n)
    })

    it('takes the name from a recipient of a claim in the dispute period', async () => {
      const f = await load()
      const until = await sponsored(f, 'soldearly')
      await f.baseRegistrar.write.approve([bob.address, id('soldearly')], {
        account: alice,
      })
      await acceptGeneralTermsForClaim(
        connection,
        f.baseRegistrar,
        id('soldearly'),
        alice.address,
        { account: bob },
      )
      await f.baseRegistrar.write.transferFrom(
        [alice.address, bob.address, id('soldearly')],
        { account: bob },
      )
      await unregister(f, 'soldearly', until)
      expect(await f.baseRegistrar.read.nameExpires([id('soldearly')])).toBe(0n)
      expect(await f.ens.read.owner([node('soldearly')])).toBe(zeroAddress)
    })

    it('refuses a renewal on each renewal path until the end of the dispute period of a sponsored or a paid registration', async () => {
      const f = await load()
      const renewals = {
        paid: (label: string) =>
          f.controller.write.renew([label, YEAR, zeroHash], {
            account: alice,
            value: YEAR_PRICE_USD,
            ...EXACT,
          }),
        credit: (label: string) =>
          f.sponsor.write.renewWithCredit([label, YEAR, zeroHash, alice.address], {
            account: registrar,
            ...EXACT,
          }),
      }
      for (const [path, register] of REGISTRATIONS)
        for (const [renewal, renew] of Object.entries(renewals)) {
          const label = `${path}renew${renewal}`
          const until = await register(f, label)
          await acceptGeneralTermsForRenewal(connection, f.controller, label, YEAR, {
            account: alice,
          })
          await exactly(until - 1n)
          await expect(renew(label)).toBeRevertedWithCustomErrorFrom(
            f.baseRegistrar,
            'DisputePeriodNotOver',
          )
          await exactly(until)
          await renew(label)
          expect(await f.baseRegistrar.read.nameExpires([id(label)])).toBe(
            until - MIN_DISPUTE_DAYS * DAY + MIN_REGISTRATION + YEAR,
          )
        }
    })

    it('clears the default resolver although the holder points the name elsewhere', async () => {
      const f = await load()
      const until = await sponsored(f, 'repointed', { resolver: f.resolver.address })
      await f.resolver.write.setText([node('repointed'), KEY, 'https://smp/alice'], {
        account: alice,
      })
      await f.ens.write.setResolver([node('repointed'), zeroAddress], {
        account: alice,
      })
      await unregister(f, 'repointed', until)
      await sponsored(f, 'repointed', { holder: bob, resolver: f.resolver.address })
      expect(await f.resolver.read.text([node('repointed'), KEY])).toBe('')
    })

    it('is not blocked by a holder who points the name at a contract that is no resolver', async () => {
      const f = await load()
      const until = await sponsored(f, 'blocking')
      await f.ens.write.setResolver([node('blocking'), f.sponsor.address], {
        account: alice,
      })
      await unregister(f, 'blocking', until)
      expect(await f.baseRegistrar.read.nameExpires([id('blocking')])).toBe(0n)
    })

    it('clears a past default resolver the name points at', async () => {
      const f = await load()
      const until = await sponsored(f, 'pastdefault', { resolver: f.resolver.address })
      await f.resolver.write.setText([node('pastdefault'), KEY, 'https://smp/alice'], {
        account: alice,
      })
      const next = await connection.viem.deployContract('SimplexResolver', [
        f.ens.address,
        f.subnameRegistrar.address,
        f.controller.address,
        zeroAddress,
      ])
      await f.controller.write.setDefaultResolver([next.address], { account: owner })
      await unregister(f, 'pastdefault', until)
      expect(await f.resolver.read.text([node('pastdefault'), KEY])).toBe('')
    })

    it('is made without a default resolver', async () => {
      const f = await load()
      const until = await sponsored(f, 'nodefault')
      await f.controller.write.setDefaultResolver([zeroAddress], { account: owner })
      await unregister(f, 'nodefault', until)
      expect(await f.baseRegistrar.read.nameExpires([id('nodefault')])).toBe(0n)
    })

    it('is refused while the registrar does not own the TLD node', async () => {
      const f = await load()
      const until = await sponsored(f, 'notlive')
      await f.ens.write.setSubnodeOwner([zeroHash, labelhash(TLD), carol.address], {
        account: owner,
      })
      await f.ens.write.setApprovalForAll([f.baseRegistrar.address, true], {
        account: carol,
      })
      await expect(unregister(f, 'notlive', until)).toBeRevertedWithoutReason()
      expect(await f.baseRegistrar.read.nameExpires([id('notlive')])).not.toBe(0n)
    })

    it('is made on the registrar by a registrar controller only', async () => {
      const f = await load()
      const until = await sponsored(f, 'directcall')
      for (const account of [owner, guardian, alice])
        await expect(
          f.baseRegistrar.write.unregister([id('directcall'), until], { account }),
        ).toBeRevertedWithoutReason()
      expect(await f.baseRegistrar.read.ownerOf([id('directcall')])).toBe(
        getAddress(alice.address),
      )
    })
  })
})
