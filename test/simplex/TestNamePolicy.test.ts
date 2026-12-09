import hre from 'hardhat'
import {
  concat,
  getAddress,
  keccak256,
  labelhash,
  pad,
  size,
  toHex,
  zeroAddress,
  zeroHash,
} from 'viem'
import { describe, expect, it } from 'vitest'

import {
  acceptGeneralTermsForRenewal,
  commitUnderCommunityTerms,
  commitUnderGeneralTerms,
  COMMUNITY_TERMS,
  COMMUNITY_TERMS_LINK,
  deployNamesV2,
  GENERAL_TERMS,
  GENERAL_TERMS_LINK,
  implementationOf,
  MIN_REGISTRATION,
  node,
  passDisputePeriod,
  proxyAdminOf,
  Reason,
  registration,
  YEAR,
  YEAR_PRICE_USD,
} from './fixtures/namesV2.js'
import { DAY } from '../fixtures/constants.js'

const GRACE_PERIOD = 90n * DAY
const KEY = 'simplex.contact'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const testClient = await connection.viem.getTestClient()
const [ownerClient, guardianClient, , aliceClient, brandClient] =
  await connection.viem.getWalletClients()
const owner = ownerClient.account
const guardian = guardianClient.account
const alice = aliceClient.account
const brand = brandClient.account

async function fixture() {
  const f = await deployNamesV2(connection, {
    owner: owner.address,
    beneficiary: guardian.address,
  })
  await f.controller.write.setDirectRegistrationOpen([true], { account: owner })
  return f
}
const load = () => connection.networkHelpers.loadFixture(fixture)
type Fixture = Awaited<ReturnType<typeof fixture>>

const implementationBoundTo = (
  controller: `0x${string}`,
  registrar: `0x${string}`,
) =>
  connection.viem.deployContract('SimplexNamePolicy', [controller, registrar])

const policyWithNoReservations = ({ namePolicyImplementation }: Fixture) =>
  connection.viem.deployContract('SimplexNamePolicyProxy', [
    namePolicyImplementation.address,
    '0x',
  ])

async function registerForAlice(
  { controller }: Fixture,
  reg: ReturnType<typeof registration>,
  commitUnderTerms = commitUnderGeneralTerms,
) {
  await commitUnderTerms(connection, controller, reg, { account: alice })
  await controller.write.register([reg], {
    account: alice,
    value: 2n * YEAR_PRICE_USD,
  })
}

async function registerCommunityNameForAlice(f: Fixture, label: string) {
  await f.namePolicy.write.addCommunityNames([[label]], { account: guardian })
  await registerForAlice(
    f,
    registration(label, alice.address),
    commitUnderCommunityTerms,
  )
}

const reserve = ({ namePolicy }: Fixture, labels: string[], account = guardian) =>
  namePolicy.write.addReservedNames([labels, Reason.Trademark], { account })

const renewForAlice = ({ controller }: Fixture, label: string) =>
  controller.write.renew([label, YEAR, zeroHash], {
    account: alice,
    value: YEAR_PRICE_USD,
  })

async function lapseWithRecord(f: Fixture, label: string) {
  await registerForAlice(
    f,
    registration(label, alice.address, { resolver: f.resolver.address }),
  )
  await f.resolver.write.setText([node(label), KEY, 'https://smp/alice'], {
    account: alice,
  })
  await connection.networkHelpers.time.increase(
    MIN_REGISTRATION + GRACE_PERIOD + 1n,
  )
}

describe('name policy', () => {
  describe('the two lists', () => {
    it('removing a name from one list leaves it on the other', async () => {
      const { namePolicy } = await load()
      const id = labelhash('bothlists')
      await namePolicy.write.addCommunityNames([['bothlists']], {
        account: owner,
      })
      await namePolicy.write.addReservedNames(
        [['bothlists'], Reason.Trademark],
        { account: owner },
      )
      await namePolicy.write.removeReservedNames([['bothlists']], {
        account: owner,
      })
      expect(await namePolicy.read.communityNames([id])).toBe(true)

      await namePolicy.write.addReservedNames(
        [['bothlists'], Reason.Trademark],
        { account: owner },
      )
      await namePolicy.write.removeCommunityNames([['bothlists']], {
        account: owner,
      })
      expect(await namePolicy.read.reservedNames([id])).toBe(Reason.Trademark)
    })

    it('registerReserved releases the reservation and keeps the community listing', async () => {
      const { namePolicy } = await load()
      const id = labelhash('bothlists')
      await namePolicy.write.addCommunityNames([['bothlists']], {
        account: owner,
      })
      await namePolicy.write.addReservedNames(
        [['bothlists'], Reason.Trademark],
        { account: owner },
      )
      await namePolicy.write.registerReserved(
        ['bothlists', brand.address, MIN_REGISTRATION],
        { account: owner },
      )
      expect(await namePolicy.read.reservedNames([id])).toBe(Reason.None)
      expect(await namePolicy.read.communityNames([id])).toBe(true)
    })
  })

  describe('addReservedNames', () => {
    it('skips a general name that is registered or in its grace period, and reserves it once free', async () => {
      const f = await load()
      const id = labelhash('heldname')
      const expectSkipped = async () => {
        for (const account of [guardian, owner])
          await expect(reserve(f, ['heldname'], account))
            .toEmitEvent('ReservedNameSkipped')
            .withArgs({ name: 'heldname' })
        expect(await f.namePolicy.read.reservedNames([id])).toBe(Reason.None)
      }
      await registerForAlice(f, registration('heldname', alice.address))
      await expectSkipped()
      await connection.networkHelpers.time.increase(MIN_REGISTRATION + 1n)
      await expectSkipped()

      await connection.networkHelpers.time.increase(GRACE_PERIOD)
      await expect(reserve(f, ['heldname']))
        .toEmitEvent('ReservedNameAdded')
        .withArgs({ name: 'heldname', reason: Reason.Trademark })
      expect(await f.namePolicy.read.reservedNames([id])).toBe(Reason.Trademark)
    })

    it('leaves a registered general name renewable', async () => {
      const f = await load()
      const id = BigInt(labelhash('heldname'))
      await registerForAlice(f, registration('heldname', alice.address))
      await reserve(f, ['heldname'])
      await passDisputePeriod(connection)
      const before = await f.baseRegistrar.read.nameExpires([id])
      await acceptGeneralTermsForRenewal(connection, f.controller, 'heldname', YEAR, {
        account: alice,
      })
      await renewForAlice(f, 'heldname')
      expect(await f.baseRegistrar.read.nameExpires([id])).toBe(before + YEAR)
    })

    it('skips a registered general name also after an attempt to list it', async () => {
      const f = await load()
      await registerForAlice(f, registration('heldname', alice.address))
      await f.namePolicy.write.addCommunityNames([['heldname']], {
        account: guardian,
      })
      await expect(reserve(f, ['heldname']))
        .toEmitEvent('ReservedNameSkipped')
        .withArgs({ name: 'heldname' })
      expect(
        await f.namePolicy.read.reservedNames([labelhash('heldname')]),
      ).toBe(Reason.None)
    })

    it('skips a registered name the admin has unlisted', async () => {
      const f = await load()
      await registerCommunityNameForAlice(f, 'community')
      await f.namePolicy.write.removeCommunityNames([['community']], {
        account: owner,
      })
      await expect(reserve(f, ['community']))
        .toEmitEvent('ReservedNameSkipped')
        .withArgs({ name: 'community' })
      expect(
        await f.namePolicy.read.reservedNames([labelhash('community')]),
      ).toBe(Reason.None)
    })

    it('reserves a community name that is registered or in its grace period', async () => {
      for (const account of [guardian, owner])
        for (const elapsed of [0n, MIN_REGISTRATION + 1n]) {
          const f = await load()
          await registerCommunityNameForAlice(f, 'community')
          if (elapsed) await connection.networkHelpers.time.increase(elapsed)
          await expect(reserve(f, ['community'], account))
            .toEmitEvent('ReservedNameAdded')
            .withArgs({ name: 'community', reason: Reason.Trademark })
          await expect(renewForAlice(f, 'community')).toBeRevertedWithCustomError(
            'NameReserved',
          )
        }
    })

    it('reserves the other names of a batch', async () => {
      const f = await load()
      await registerForAlice(f, registration('heldname', alice.address))
      await registerCommunityNameForAlice(f, 'community')
      await reserve(f, ['freename', 'heldname', 'community', 'otherfree'])
      const reasons = await Promise.all(
        ['freename', 'heldname', 'community', 'otherfree'].map((label) =>
          f.namePolicy.read.reservedNames([labelhash(label)]),
        ),
      )
      expect(reasons).toEqual([
        Reason.Trademark,
        Reason.None,
        Reason.Trademark,
        Reason.Trademark,
      ])
    })
  })

  describe('upgrades', () => {
    it('only the ProxyAdmin owner upgrades the policy', async () => {
      const { controller, baseRegistrar, namePolicy } = await load()
      const next = await implementationBoundTo(
        controller.address,
        baseRegistrar.address,
      )
      const proxyAdmin = await proxyAdminOf(connection, namePolicy.address)
      await expect(
        proxyAdmin.write.upgradeAndCall(
          [namePolicy.address, next.address, '0x'],
          { account: guardian },
        ),
      ).toBeRevertedWithCustomError('OwnableUnauthorizedAccount')
      await proxyAdmin.write.upgradeAndCall(
        [namePolicy.address, next.address, '0x'],
        { account: owner },
      )
      expect(await implementationOf(connection, namePolicy.address)).toBe(
        getAddress(next.address),
      )
    })

    it('an upgrade preserves the reserved and community lists, the terms and the acceptances', async () => {
      const { controller, baseRegistrar, namePolicy } = await load()
      await namePolicy.write.addReservedNames(
        [['reservedname'], Reason.Trademark],
        { account: owner },
      )
      await namePolicy.write.addCommunityNames([['community']], {
        account: owner,
      })
      const commitment = await controller.read.makeCommitment([
        registration('community', alice.address),
      ])
      await namePolicy.write.commitUnderCommunityTerms(
        [commitment, COMMUNITY_TERMS],
        { account: alice },
      )

      const next = await implementationBoundTo(
        controller.address,
        baseRegistrar.address,
      )
      const proxyAdmin = await proxyAdminOf(connection, namePolicy.address)
      await proxyAdmin.write.upgradeAndCall(
        [namePolicy.address, next.address, '0x'],
        { account: owner },
      )

      expect(
        await namePolicy.read.reservedNames([labelhash('reservedname')]),
      ).toBe(Reason.Trademark)
      expect(
        await namePolicy.read.communityNames([labelhash('community')]),
      ).toBe(true)
      expect(await namePolicy.read.generalTermsHash()).toBe(GENERAL_TERMS)
      expect(await namePolicy.read.generalTermsLink()).toBe(GENERAL_TERMS_LINK)
      expect(await namePolicy.read.communityTermsHash()).toBe(
        COMMUNITY_TERMS,
      )
      expect(await namePolicy.read.communityTermsLink()).toBe(
        COMMUNITY_TERMS_LINK,
      )
      expect(
        await namePolicy.read.acceptedTerms([commitment, alice.address]),
      ).toBe(COMMUNITY_TERMS)
    })

    it('the terms take slots 1, 5, 6 and 7 of the proxy', async () => {
      const { namePolicy } = await load()
      const slot = async (i: number) =>
        publicClient.getStorageAt({
          address: namePolicy.address,
          slot: pad(toHex(i)),
        })
      const longString = (link: string) =>
        pad(toHex(2n * BigInt(size(toHex(link))) + 1n))
      expect(await slot(1)).toBe(COMMUNITY_TERMS)
      expect(await slot(5)).toBe(longString(COMMUNITY_TERMS_LINK))
      expect(await slot(6)).toBe(longString(GENERAL_TERMS_LINK))
      expect(await slot(7)).toBe(GENERAL_TERMS)
    })

    it('renewal acceptances take slot 8 of the proxy', async () => {
      const { namePolicy } = await load()
      const id = BigInt(labelhash('heldname'))
      await namePolicy.write.acceptGeneralTermsForRenewal(
        [id, 0n, YEAR, GENERAL_TERMS],
        { account: alice },
      )
      const entry = (key: `0x${string}`, slot: `0x${string}`) =>
        keccak256(concat([key, slot]))
      const slot = entry(
        pad(toHex(YEAR)),
        entry(
          pad(toHex(0)),
          entry(pad(alice.address), entry(pad(toHex(id)), pad(toHex(8)))),
        ),
      )
      expect(
        await publicClient.getStorageAt({ address: namePolicy.address, slot }),
      ).toBe(GENERAL_TERMS)
    })
  })

  describe('registerReserved', () => {
    it('registers to the owner with the current default resolver, after clearing the records on a former one', async () => {
      const f = await load()
      await lapseWithRecord(f, 'brandname')
      await f.namePolicy.write.addReservedNames(
        [['brandname'], Reason.Trademark],
        { account: owner },
      )
      const current = await connection.viem.deployContract('SimplexResolver', [
        f.ens.address,
        f.subnameRegistrar.address,
        f.controller.address,
        zeroAddress,
      ])
      await f.controller.write.setDefaultResolver([current.address], {
        account: owner,
      })

      await f.namePolicy.write.registerReserved(
        ['brandname', brand.address, MIN_REGISTRATION],
        { account: owner },
      )

      expect(
        await f.baseRegistrar.read.ownerOf([BigInt(labelhash('brandname'))]),
      ).toBe(getAddress(brand.address))
      expect(await f.ens.read.owner([node('brandname')])).toBe(
        getAddress(brand.address),
      )
      expect(await f.ens.read.resolver([node('brandname')])).toBe(
        getAddress(current.address),
      )
      expect(await f.resolver.read.text([node('brandname'), KEY])).toBe('')
    })

    it('with no default resolver, registers to the owner after clearing the records on a former one, and leaves the registry resolver unchanged', async () => {
      const f = await load()
      await lapseWithRecord(f, 'barename')
      await f.namePolicy.write.addReservedNames(
        [['barename'], Reason.Trademark],
        { account: owner },
      )
      await f.controller.write.setDefaultResolver([zeroAddress], {
        account: owner,
      })

      await f.namePolicy.write.registerReserved(
        ['barename', brand.address, MIN_REGISTRATION],
        { account: owner },
      )

      expect(
        await f.baseRegistrar.read.ownerOf([BigInt(labelhash('barename'))]),
      ).toBe(getAddress(brand.address))
      expect(await f.ens.read.owner([node('barename')])).toBe(
        getAddress(brand.address),
      )
      expect(await f.ens.read.resolver([node('barename')])).toBe(
        getAddress(f.resolver.address),
      )
      expect(await f.resolver.read.text([node('barename'), KEY])).toBe('')
    })

    it('reverts once the policy is removed as a registrar controller', async () => {
      const { baseRegistrar, namePolicy } = await load()
      expect(await baseRegistrar.read.controllers([namePolicy.address])).toBe(
        true,
      )
      await namePolicy.write.addReservedNames(
        [['brandname'], Reason.Trademark],
        { account: owner },
      )
      await baseRegistrar.write.removeController([namePolicy.address])
      await expect(
        namePolicy.write.registerReserved(
          ['brandname', brand.address, MIN_REGISTRATION],
          { account: owner },
        ),
      ).toBeRevertedWithoutReason()
    })
  })

  describe('the controller', () => {
    it('available() reads the reserved list of the current policy', async () => {
      const f = await load()
      await f.namePolicy.write.addReservedNames(
        [['freename'], Reason.Trademark],
        { account: owner },
      )
      expect(await f.controller.read.available(['freename'])).toBe(false)

      const other = await policyWithNoReservations(f)
      await f.controller.write.setNamePolicy([other.address], {
        account: owner,
      })
      expect(await f.controller.read.available(['freename'])).toBe(true)
    })

    it('renewal reads the reserved list of the current policy', async () => {
      const f = await load()
      await registerCommunityNameForAlice(f, 'heldname')
      await reserve(f, ['heldname'], owner)
      await expect(renewForAlice(f, 'heldname')).toBeRevertedWithCustomError(
        'NameReserved',
      )

      const other = await connection.viem.getContractAt(
        'SimplexNamePolicy',
        (await policyWithNoReservations(f)).address,
      )
      await other.write.setGeneralTerms([GENERAL_TERMS_LINK], { account: owner })
      await f.controller.write.setNamePolicy([other.address], {
        account: owner,
      })
      await acceptGeneralTermsForRenewal(connection, f.controller, 'heldname', YEAR, {
        account: alice,
      })
      await passDisputePeriod(connection)
      await renewForAlice(f, 'heldname')
    })

    it('setNamePolicy reverts for zero and for a policy bound to another controller', async () => {
      const { controller, baseRegistrar, namePolicy, implementation } = await load()
      await expect(
        controller.write.setNamePolicy([zeroAddress], { account: owner }),
      ).toBeRevertedWithCustomError('ZeroAddress')
      const boundElsewhere = await implementationBoundTo(
        implementation.address,
        baseRegistrar.address,
      )
      await expect(
        controller.write.setNamePolicy([boundElsewhere.address], {
          account: owner,
        }),
      ).toBeRevertedWithCustomError('NamePolicyMismatch')
      expect(await controller.read.namePolicy()).toBe(
        getAddress(namePolicy.address),
      )
    })
  })

  describe('the implementation', () => {
    it('reverts every write made to it directly', async () => {
      const { namePolicyImplementation } = await load()
      await expect(
        namePolicyImplementation.write.addReservedNames(
          [['brandname'], Reason.Trademark],
          { account: guardian },
        ),
      ).toBeRevertedWithCustomError('NotProxy')
      await expect(
        namePolicyImplementation.write.setGeneralTerms([GENERAL_TERMS_LINK], {
          account: owner,
        }),
      ).toBeRevertedWithCustomError('NotProxy')
      await expect(
        namePolicyImplementation.write.setCommunityTerms(
          [COMMUNITY_TERMS_LINK],
          { account: owner },
        ),
      ).toBeRevertedWithCustomError('NotProxy')
    })

    it("the controller's setNamePolicy reverts for it", async () => {
      const { controller, namePolicy, namePolicyImplementation } = await load()
      await expect(
        controller.write.setNamePolicy([namePolicyImplementation.address], {
          account: owner,
        }),
      ).toBeRevertedWithCustomErrorFrom(namePolicyImplementation, 'NotProxy')
      expect(await controller.read.namePolicy()).toBe(
        getAddress(namePolicy.address),
      )
    })

    it('a registration hook call reverts even from the controller', async () => {
      const { controller, namePolicyImplementation } = await load()
      await testClient.impersonateAccount({ address: controller.address })
      await testClient.setBalance({
        address: controller.address,
        value: 10n ** 18n,
      })
      await expect(
        namePolicyImplementation.write.consumeRegistration(
          ['brandname', labelhash('brandname'), zeroHash, alice.address],
          { account: controller.address },
        ),
      ).toBeRevertedWithCustomError('NotProxy')
    })

    it('a registrar pointed at it reverts every claim', async () => {
      const f = await load()
      await registerForAlice(f, registration('heldname', alice.address))
      const id = BigInt(labelhash('heldname'))
      await f.baseRegistrar.write.approve([brand.address, id], {
        account: alice,
      })
      await f.baseRegistrar.write.setNamePolicy(
        [f.namePolicyImplementation.address],
        { account: owner },
      )
      await expect(
        f.baseRegistrar.write.transferFrom([alice.address, brand.address, id], {
          account: brand,
        }),
      ).toBeRevertedWithCustomErrorFrom(f.namePolicyImplementation, 'NotProxy')
    })
  })
})
