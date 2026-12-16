import hre from 'hardhat'
import { labelhash, namehash, zeroAddress, zeroHash } from 'viem'

import {
  acceptGeneralTermsForRenewal,
  commitUnderCommunityTerms,
  commitUnderGeneralTerms,
  currentStack,
  deployNamePolicy,
  implementationOf,
  MIN_DISPUTE_DAYS,
  passDisputePeriod,
  proxyAdminOf,
  stackDeployment,
} from './fixtures/namesV2.js'
import { DAY } from '../fixtures/constants.js'

const TRADEMARK = 2 // SimplexNamePolicy.Reason.Trademark
const NONE = 0 // SimplexNamePolicy.Reason.None

/**
 * Deploy SimplexController behind an ERC1967 proxy. The implementation's
 * constructor calls _disableInitializers(); initialize() is invoked
 * atomically as the proxy's constructor data. Tests interact with the
 * proxy address using the implementation ABI.
 */
async function deploySimplexControllerProxy(
  args: {
    base: `0x${string}`
    prices: `0x${string}`
    minCommitmentAge: bigint
    maxCommitmentAge: bigint
    ens: `0x${string}`
    config: {
      tldNode: `0x${string}`
      tldSuffix: string
      minCharLength: number
      smpxNft: `0x${string}`
      nftGateEnabled: boolean
    }
    ownerAddress: `0x${string}`
  },
  stack = currentStack(connection),
) {
  const { contract: controller, implementation } = await stack.behindProxy(
    'SimplexController',
    [],
    args.ownerAddress,
    [
      args.base,
      args.prices,
      args.minCommitmentAge,
      args.maxCommitmentAge,
      args.ens,
      args.config,
      args.ownerAddress,
    ],
  )
  return { controller, implementation, proxyAddress: controller.address }
}

const REGISTRATION_TIME = 730n * DAY
const RENEWAL_TIME = 365n * DAY
const GRACE_PERIOD = 90n * DAY

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const testClient = await connection.viem.getTestClient()
const [ownerClient, registrantClient, otherClient] =
  await connection.viem.getWalletClients()
const ownerAccount = ownerClient.account
const registrantAccount = registrantClient.account
const otherAccount = otherClient.account

async function fixture() {
  const stack = stackDeployment(connection)
  const { contract: ensRegistry } = await stack.behindProxy(
    'ENSRegistry',
    [],
    ownerAccount.address,
    [ownerAccount.address],
  )
  const { contract: baseRegistrar } = await stack.behindProxy(
    'BaseRegistrarImplementation',
    [ensRegistry.address, namehash('testing')],
    ownerAccount.address,
    [ensRegistry.address, namehash('testing'), ownerAccount.address],
  )
  await ensRegistry.write.setSubnodeOwner([
    zeroHash,
    labelhash('testing'),
    baseRegistrar.address,
  ])

  const mockNft = await connection.viem.deployContract('MockSMPXNFT', [])
  await mockNft.write.mint([registrantAccount.address])

  const dummyOracle = await connection.viem.deployContract('DummyOracle', [
    100000000n,
  ])
  const priceOracle = await connection.viem.deployContract(
    'StablePriceOracle',
    [dummyOracle.address, [0n, 0n, 4n, 2n, 1n]],
  )

  const { controller, proxyAddress } = await deploySimplexControllerProxy(
    {
      base: baseRegistrar.address,
      prices: priceOracle.address,
      minCommitmentAge: 600n,
      maxCommitmentAge: 86400n,
      ens: ensRegistry.address,
      config: {
        tldNode: namehash('testing'),
        tldSuffix: '.testing',
        minCharLength: 6,
        smpxNft: mockNft.address,
        nftGateEnabled: true,
      },
      ownerAddress: ownerAccount.address,
    },
    stack,
  )

  await baseRegistrar.write.addController([controller.address])
  // The payable path is gated by the direct registration switch, which ships closed.
  await controller.write.setDirectRegistrationOpen([true], {
    account: ownerAccount,
  })
  const { namePolicy } = await deployNamePolicy(
    connection,
    controller,
    baseRegistrar,
    ownerAccount.address,
    stack,
  )
  await stack.upgrade()
  return {
    ensRegistry,
    baseRegistrar,
    dummyOracle,
    priceOracle,
    controller,
    implementation: await connection.viem.getContractAt(
      'SimplexController',
      await implementationOf(connection, controller.address),
    ),
    proxyAddress,
    mockNft,
    namePolicy,
  }
}

const loadFixture = async () => connection.networkHelpers.loadFixture(fixture)

async function commitAndRegister(
  controller: any,
  label: string,
  account: any,
  duration: bigint = REGISTRATION_TIME,
  commitUnderTerms = commitUnderGeneralTerms,
) {
  const registration = {
    label,
    owner: account.address,
    duration,
    secret: zeroHash,
    resolver: zeroAddress,
    data: [],
    reverseRecord: 0,
    referrer: zeroHash,
  }
  await commitUnderTerms(connection, controller, registration, { account })
  await testClient.increaseTime({ seconds: 601 })
  await testClient.mine({ blocks: 1 })
  const price = await controller.read.rentPrice([label, duration])
  const value = price.base + price.premium
  await controller.write.register([registration], { account, value })
}

describe('SimplexController', () => {
  describe('Name length gate', () => {
    it('rejects names shorter than minCharLength', async () => {
      const { controller } = await loadFixture()
      const registration = {
        label: 'short',
        owner: registrantAccount.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], {
        account: registrantAccount,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice([
        'short',
        REGISTRATION_TIME,
      ])
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: price.base + price.premium,
        }),
      ).toBeRevertedWithCustomError('NameTooShort')
    })

    it('accepts names at exactly minCharLength', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'sixchr', registrantAccount)
    })

    it('accepts names longer than minCharLength', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'longername', registrantAccount)
    })
  })

  describe('Admin: setMinCharLength', () => {
    it('allows owner to decrease minCharLength', async () => {
      const { controller } = await loadFixture()
      await controller.write.setMinCharLength([5], { account: ownerAccount })
      expect(await controller.read.minCharLength()).toBe(5)
    })

    it('rejects increasing minCharLength', async () => {
      const { controller } = await loadFixture()
      await controller.write.setMinCharLength([5], { account: ownerAccount })
      await expect(
        controller.write.setMinCharLength([6], { account: ownerAccount }),
      ).toBeRevertedWithCustomError('MinCharLengthCanOnlyDecrease')
    })

    it('rejects setting same minCharLength', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.write.setMinCharLength([6], { account: ownerAccount }),
      ).toBeRevertedWithCustomError('MinCharLengthCanOnlyDecrease')
    })

    it('rejects non-owner', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.write.setMinCharLength([5], {
          account: registrantAccount,
        }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
    })

    it('allows registration of shorter names after decrease', async () => {
      const { controller } = await loadFixture()
      await controller.write.setMinCharLength([3], { account: ownerAccount })
      await commitAndRegister(controller, 'abc', registrantAccount)
    })
  })

  describe('Reserved names', () => {
    it('rejects registration of reserved name', async () => {
      const { controller, namePolicy } = await loadFixture()
      await namePolicy.write.addReservedNames([['simplex'], TRADEMARK], {
        account: ownerAccount,
      })
      const registration = {
        label: 'simplex',
        owner: registrantAccount.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], {
        account: registrantAccount,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice([
        'simplex',
        REGISTRATION_TIME,
      ])
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: price.base + price.premium,
        }),
      ).toBeRevertedWithCustomErrorFrom(namePolicy, 'NameReserved')
    })

    it('allows registration after removing reserved name', async () => {
      const { controller, namePolicy } = await loadFixture()
      await namePolicy.write.addReservedNames([['testname'], TRADEMARK], {
        account: ownerAccount,
      })
      await namePolicy.write.removeReservedNames([['testname']], {
        account: ownerAccount,
      })
      await commitAndRegister(controller, 'testname', registrantAccount)
    })

    it('admin can register reserved name via registerReserved', async () => {
      const { namePolicy, baseRegistrar } = await loadFixture()
      await namePolicy.write.addReservedNames([['simplex'], TRADEMARK], {
        account: ownerAccount,
      })
      await namePolicy.write.registerReserved(
        ['simplex', registrantAccount.address, REGISTRATION_TIME],
        { account: ownerAccount },
      )
      const tokenOwner = await baseRegistrar.read.ownerOf([
        BigInt(labelhash('simplex')),
      ])
      expect(tokenOwner.toLowerCase()).toBe(
        registrantAccount.address.toLowerCase(),
      )
    })

    it('rejects non-owner adding reserved name', async () => {
      const { namePolicy } = await loadFixture()
      await expect(
        namePolicy.write.addReservedNames([['simplex'], TRADEMARK], {
          account: registrantAccount,
        }),
      ).toBeRevertedWithCustomError('NotOwnerOrBeneficiary')
    })

    it('reserves and unreserves many names in a single transaction', async () => {
      const { namePolicy } = await loadFixture()
      const labels = ['alpha', 'bravo', 'charlie', 'delta', 'echo']
      const { keccak256, toBytes } = await import('viem')
      await namePolicy.write.addReservedNames([labels, TRADEMARK], {
        account: ownerAccount,
      })
      for (const l of labels) {
        expect(
          await namePolicy.read.reservedNames([keccak256(toBytes(l))]),
        ).toBe(TRADEMARK)
      }
      await namePolicy.write.removeReservedNames([labels], {
        account: ownerAccount,
      })
      for (const l of labels) {
        expect(
          await namePolicy.read.reservedNames([keccak256(toBytes(l))]),
        ).toBe(NONE)
      }
    })

    it('empty bulk-add is a no-op (does not revert)', async () => {
      const { namePolicy } = await loadFixture()
      await namePolicy.write.addReservedNames([[], TRADEMARK], {
        account: ownerAccount,
      })
    })
  })

  describe('NFT gate', () => {
    it('allows NFT holder to register', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'holder', registrantAccount)
    })

    it('rejects non-NFT-holder', async () => {
      const { controller } = await loadFixture()
      const registration = {
        label: 'noholder',
        owner: otherAccount.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], { account: otherAccount })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice([
        'noholder',
        REGISTRATION_TIME,
      ])
      await expect(
        controller.write.register([registration], {
          account: otherAccount,
          value: price.base + price.premium,
        }),
      ).toBeRevertedWithCustomError('NftRequired')
    })

    it('allows anyone after NFT gate is disabled', async () => {
      const { controller } = await loadFixture()
      await controller.write.disableNftGate([], { account: ownerAccount })
      await commitAndRegister(controller, 'anyone', otherAccount)
    })

    it('disableNftGate is one-way', async () => {
      const { controller } = await loadFixture()
      await controller.write.disableNftGate([], { account: ownerAccount })
      await expect(
        controller.write.disableNftGate([], { account: ownerAccount }),
      ).toBeRevertedWithCustomError('NftGateCanOnlyBeDisabled')
    })

    it('rejects non-owner disabling gate', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.write.disableNftGate([], { account: registrantAccount }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
    })
  })

  describe('Commit-reveal (unchanged from ENS)', () => {
    it('registers a name with commit-reveal flow', async () => {
      const { controller, baseRegistrar } = await loadFixture()
      await commitAndRegister(controller, 'testname', registrantAccount)
      const tokenOwner = await baseRegistrar.read.ownerOf([
        BigInt(labelhash('testname')),
      ])
      expect(tokenOwner.toLowerCase()).toBe(
        registrantAccount.address.toLowerCase(),
      )
    })

    it('rejects registration with insufficient value', async () => {
      const { controller } = await loadFixture()
      const registration = {
        label: 'testname',
        owner: registrantAccount.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], {
        account: registrantAccount,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: 0n,
        }),
      ).toBeRevertedWithCustomError('InsufficientValue')
    })
  })

  describe('SimplexController without NFT gate (.simplex config)', () => {
    async function noGateFixture() {
      const stack = stackDeployment(connection)
      const { contract: ensRegistry } = await stack.behindProxy(
        'ENSRegistry',
        [],
        ownerAccount.address,
        [ownerAccount.address],
      )
      const { contract: baseRegistrar } = await stack.behindProxy(
        'BaseRegistrarImplementation',
        [ensRegistry.address, namehash('simplex')],
        ownerAccount.address,
        [ensRegistry.address, namehash('simplex'), ownerAccount.address],
      )

      await ensRegistry.write.setSubnodeOwner([
        zeroHash,
        labelhash('simplex'),
        baseRegistrar.address,
      ])

      const dummyOracle = await connection.viem.deployContract('DummyOracle', [
        100000000n,
      ])
      const priceOracle = await connection.viem.deployContract(
        'StablePriceOracle',
        [dummyOracle.address, [0n, 0n, 4n, 2n, 1n]],
      )

      const { controller } = await deploySimplexControllerProxy(
        {
          base: baseRegistrar.address,
          prices: priceOracle.address,
          minCommitmentAge: 600n,
          maxCommitmentAge: 86400n,
          ens: ensRegistry.address,
          config: {
            tldNode: namehash('simplex'),
            tldSuffix: '.simplex',
            minCharLength: 6,
            smpxNft: zeroAddress,
            nftGateEnabled: false,
          },
          ownerAddress: ownerAccount.address,
        },
        stack,
      )

      await baseRegistrar.write.addController([controller.address])
      await controller.write.setDirectRegistrationOpen([true], {
        account: ownerAccount,
      })
      await deployNamePolicy(
        connection,
        controller,
        baseRegistrar,
        ownerAccount.address,
        stack,
      )

      await stack.upgrade()
      return { controller, baseRegistrar }
    }

    const loadNoGateFixture = async () =>
      connection.networkHelpers.loadFixture(noGateFixture)

    it('allows anyone to register without NFT', async () => {
      const { controller } = await loadNoGateFixture()
      await commitAndRegister(controller, 'anyone', otherAccount)
    })

    it('still enforces minCharLength', async () => {
      const { controller } = await loadNoGateFixture()
      const registration = {
        label: 'short',
        owner: otherAccount.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], { account: otherAccount })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice([
        'short',
        REGISTRATION_TIME,
      ])
      await expect(
        controller.write.register([registration], {
          account: otherAccount,
          value: price.base + price.premium,
        }),
      ).toBeRevertedWithCustomError('NameTooShort')
    })
  })

  describe('Upgradeability through the ProxyAdmin', () => {
    it('re-initializing the proxy reverts', async () => {
      const { controller, baseRegistrar, priceOracle, ensRegistry, mockNft } =
        await loadFixture()
      await expect(
        controller.write.initialize(
          [
            baseRegistrar.address,
            priceOracle.address,
            600n,
            86400n,
            ensRegistry.address,
            {
              tldNode: namehash('testing'),
              tldSuffix: '.testing',
              minCharLength: 6,
              smpxNft: mockNft.address,
              nftGateEnabled: true,
            },
            ownerAccount.address,
          ],
          { account: otherAccount },
        ),
      ).toBeRevertedWithString('Initializable: contract is already initialized')
    })

    it('implementation contract cannot be initialized directly', async () => {
      const { implementation, baseRegistrar, priceOracle, ensRegistry, mockNft } =
        await loadFixture()
      // The constructor of SimplexController calls _disableInitializers().
      // Anyone calling initialize() on the implementation directly must revert.
      await expect(
        implementation.write.initialize(
          [
            baseRegistrar.address,
            priceOracle.address,
            600n,
            86400n,
            ensRegistry.address,
            {
              tldNode: namehash('testing'),
              tldSuffix: '.testing',
              minCharLength: 6,
              smpxNft: mockNft.address,
              nftGateEnabled: true,
            },
            otherAccount.address,
          ],
          { account: otherAccount },
        ),
      ).toBeRevertedWithString('Initializable: contract is already initialized')
    })

    it('non-owner cannot upgrade the proxy', async () => {
      const { controller } = await loadFixture()
      const newImpl = await connection.viem.deployContract(
        'SimplexController',
        [],
      )
      const proxyAdmin = await proxyAdminOf(connection, controller.address)
      await expect(
        proxyAdmin.write.upgradeAndCall(
          [controller.address, newImpl.address, '0x'],
          { account: registrantAccount },
        ),
      ).toBeRevertedWithCustomError('OwnableUnauthorizedAccount')
    })

    it('owner can upgrade and storage is preserved', async () => {
      const { controller, namePolicy } = await loadFixture()
      // Mutate some state through the proxy to prove it survives the upgrade.
      await controller.write.setMinCharLength([5], { account: ownerAccount })

      const newImpl = await connection.viem.deployContract(
        'SimplexController',
        [],
      )
      const proxyAdmin = await proxyAdminOf(connection, controller.address)
      await proxyAdmin.write.upgradeAndCall(
        [controller.address, newImpl.address, '0x'],
        { account: ownerAccount },
      )

      expect(await controller.read.minCharLength()).toBe(5)
      expect((await controller.read.namePolicy()).toLowerCase()).toBe(
        namePolicy.address.toLowerCase(),
      )
    })

    it('upgraded controller can still register names', async () => {
      const { controller } = await loadFixture()
      const newImpl = await connection.viem.deployContract(
        'SimplexController',
        [],
      )
      const proxyAdmin = await proxyAdminOf(connection, controller.address)
      await proxyAdmin.write.upgradeAndCall(
        [controller.address, newImpl.address, '0x'],
        { account: ownerAccount },
      )
      await commitAndRegister(controller, 'postupgrade', registrantAccount)
    })

    it('initial owner is the address passed to initialize, not the deployer', async () => {
      const { controller } = await loadFixture()
      expect((await controller.read.owner()).toLowerCase()).toBe(
        ownerAccount.address.toLowerCase(),
      )
    })
  })

  describe('Refund / withdraw to smart-contract receiver (M-1)', () => {
    it('withdraw succeeds when the beneficiary is a contract with a non-trivial fallback', async () => {
      const { controller, baseRegistrar, priceOracle, ensRegistry, mockNft } =
        await loadFixture()

      // Build a fresh proxy whose beneficiary is a contract whose receive()
      // does an SSTORE (>2300 gas). The earlier `.transfer()` would
      // have reverted; the `.call{value:}` form must succeed.
      const gasHog = await connection.viem.deployContract('GasHogReceiver', [])
      const { controller: gasHogOwnedController } = await deploySimplexControllerProxy({
        base: baseRegistrar.address,
        prices: priceOracle.address,
        minCommitmentAge: 600n,
        maxCommitmentAge: 86400n,
        ens: ensRegistry.address,
        config: {
          tldNode: namehash('testing'),
          tldSuffix: '.testing',
          minCharLength: 6,
          smpxNft: mockNft.address,
          nftGateEnabled: true,
        },
        ownerAddress: ownerAccount.address,
      })
      await gasHogOwnedController.write.setBeneficiary([gasHog.address], {
        account: ownerAccount,
      })

      // Seed the controller with some balance; the owner triggers withdraw.
      await testClient.setBalance({
        address: gasHogOwnedController.address,
        value: 1_000_000_000_000_000_000n,
      })

      await gasHogOwnedController.write.withdraw([1_000_000_000_000_000_000n], {
        account: ownerAccount,
      })

      expect(await gasHog.read.lastReceived()).toBeGreaterThan(0n)
    })

    it('register refund succeeds when caller is a contract with a non-trivial fallback', async () => {
      const { controller, mockNft } = await loadFixture()
      const gasHog = await connection.viem.deployContract('GasHogReceiver', [])
      // Mint NFT to the gas-hog contract so it passes the gate.
      await mockNft.write.mint([gasHog.address])

      // Have the gas-hog send a register tx by impersonating it via
      // setBalance + setCode trick — viem testClient supports impersonation.
      await testClient.impersonateAccount({ address: gasHog.address })
      await testClient.setBalance({
        address: gasHog.address,
        value: 10_000_000_000_000_000_000n,
      })

      const registration = {
        label: 'refunde',
        owner: gasHog.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      await commitUnderGeneralTerms(connection, controller, registration, {
        account: gasHog.address,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice(['refunde', REGISTRATION_TIME])
      // Send 10x the price; the controller must refund the excess via .call.
      await controller.write.register([registration], {
        account: gasHog.address,
        value: (price.base + price.premium) * 10n,
      })

      expect(await gasHog.read.lastReceived()).toBeGreaterThan(0n)
    })
  })

  describe('registerReserved access checks (M-2)', () => {
    it('reverts when the name is not in reservedNames', async () => {
      const { namePolicy } = await loadFixture()
      await expect(
        namePolicy.write.registerReserved(
          ['unreservedname', registrantAccount.address, REGISTRATION_TIME],
          { account: ownerAccount },
        ),
      ).toBeRevertedWithCustomError('NameNotReserved')
    })

    it('reverts when duration is below MIN_REGISTRATION_DURATION', async () => {
      const { namePolicy } = await loadFixture()
      await namePolicy.write.addReservedNames([['shortdur'], TRADEMARK], {
        account: ownerAccount,
      })
      await expect(
        namePolicy.write.registerReserved(
          ['shortdur', registrantAccount.address, 1n],
          { account: ownerAccount },
        ),
      ).toBeRevertedWithCustomError('DurationTooShort')
    })

    it('reverts for non-owner caller', async () => {
      const { namePolicy } = await loadFixture()
      await namePolicy.write.addReservedNames([['acl'], TRADEMARK], { account: ownerAccount })
      await expect(
        namePolicy.write.registerReserved(
          ['acl', registrantAccount.address, REGISTRATION_TIME],
          { account: registrantAccount },
        ),
      ).toBeRevertedWithCustomError('NotOwner')
    })
  })

  describe('Two-step ownership transfer (L-1)', () => {
    it('transferOwnership sets pendingOwner without changing owner', async () => {
      const { controller } = await loadFixture()
      await controller.write.transferOwnership([registrantAccount.address], {
        account: ownerAccount,
      })
      expect((await controller.read.owner()).toLowerCase()).toBe(
        ownerAccount.address.toLowerCase(),
      )
      expect((await controller.read.pendingOwner()).toLowerCase()).toBe(
        registrantAccount.address.toLowerCase(),
      )
    })

    it('acceptOwnership by pending owner completes the transfer', async () => {
      const { controller } = await loadFixture()
      await controller.write.transferOwnership([registrantAccount.address], {
        account: ownerAccount,
      })
      await controller.write.acceptOwnership([], { account: registrantAccount })
      expect((await controller.read.owner()).toLowerCase()).toBe(
        registrantAccount.address.toLowerCase(),
      )
    })

    it('acceptOwnership reverts when called by a non-pending account', async () => {
      const { controller } = await loadFixture()
      await controller.write.transferOwnership([registrantAccount.address], {
        account: ownerAccount,
      })
      await expect(
        controller.write.acceptOwnership([], { account: otherAccount }),
      ).toBeRevertedWithString('Ownable2Step: caller is not the new owner')
    })

    it('old owner loses admin rights after handover is accepted', async () => {
      const { controller } = await loadFixture()
      await controller.write.transferOwnership([registrantAccount.address], {
        account: ownerAccount,
      })
      await controller.write.acceptOwnership([], { account: registrantAccount })
      await expect(
        controller.write.setMinCharLength([5], { account: ownerAccount }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
    })

    it('a typo in transferOwnership does not lose admin: original owner stays', async () => {
      const { controller } = await loadFixture()
      // simulate a fat-fingered transferOwnership: the wrong address
      // never calls acceptOwnership, so the original owner is preserved.
      await controller.write.transferOwnership([otherAccount.address], {
        account: ownerAccount,
      })
      // original owner can still administer
      await controller.write.setMinCharLength([5], { account: ownerAccount })
      expect(await controller.read.minCharLength()).toBe(5)
    })
  })

  describe('Initializer config bounds (L-3)', () => {
    it('reverts when _maxCommitmentAge exceeds 30 days', async () => {
      // 30 days + 1 second
      const tooHigh = 30n * 86400n + 1n
      const { baseRegistrar, priceOracle, ensRegistry, mockNft } =
        await loadFixture()
      await expect(
        deploySimplexControllerProxy({
          base: baseRegistrar.address,
          prices: priceOracle.address,
          minCommitmentAge: 600n,
          maxCommitmentAge: tooHigh,
          ens: ensRegistry.address,
          config: {
            tldNode: namehash('testing'),
            tldSuffix: '.testing',
            minCharLength: 6,
            smpxNft: mockNft.address,
            nftGateEnabled: true,
          },
          ownerAddress: ownerAccount.address,
        }),
      ).rejects.toThrow(/MaxCommitmentAgeTooHigh/)
    })

    it('accepts _maxCommitmentAge at exactly 30 days', async () => {
      const exact = 30n * 86400n
      const { baseRegistrar, priceOracle, ensRegistry, mockNft } =
        await loadFixture()
      const { controller } = await deploySimplexControllerProxy({
        base: baseRegistrar.address,
        prices: priceOracle.address,
        minCommitmentAge: 600n,
        maxCommitmentAge: exact,
        ens: ensRegistry.address,
        config: {
          tldNode: namehash('testing'),
          tldSuffix: '.testing',
          minCharLength: 6,
          smpxNft: mockNft.address,
          nftGateEnabled: true,
        },
        ownerAddress: ownerAccount.address,
      })
      expect(await controller.read.maxCommitmentAge()).toBe(exact)
    })
  })

  describe('Price oracle admin (setPriceOracle)', () => {
    it('owner can swap the price oracle', async () => {
      const { controller, dummyOracle } = await loadFixture()
      // Deploy a second oracle (different prices) to swap to.
      const newStable = await connection.viem.deployContract(
        'StablePriceOracle',
        [dummyOracle.address, [0n, 0n, 0n, 0n, 0n]],
      )
      await controller.write.setPriceOracle([newStable.address], {
        account: ownerAccount,
      })
      expect((await controller.read.prices()).toLowerCase()).toBe(
        newStable.address.toLowerCase(),
      )
    })

    it('rejects non-owner setPriceOracle', async () => {
      const { controller, dummyOracle } = await loadFixture()
      const newStable = await connection.viem.deployContract(
        'StablePriceOracle',
        [dummyOracle.address, [0n, 0n, 0n, 0n, 0n]],
      )
      await expect(
        controller.write.setPriceOracle([newStable.address], {
          account: registrantAccount,
        }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
    })

    it('rejects setPriceOracle with the zero address', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.write.setPriceOracle([zeroAddress], {
          account: ownerAccount,
        }),
      ).toBeRevertedWithCustomError('ZeroAddress')
    })

    it('registration uses the new oracle after a swap', async () => {
      const { controller, dummyOracle } = await loadFixture()
      // Swap to a zero-price oracle. Registration should then succeed with
      // value=0 (the controller refuses msg.value < totalPrice; totalPrice=0
      // means anything passes).
      const freeOracle = await connection.viem.deployContract(
        'StablePriceOracle',
        [dummyOracle.address, [0n, 0n, 0n, 0n, 0n]],
      )
      await controller.write.setPriceOracle([freeOracle.address], {
        account: ownerAccount,
      })

      const registration = {
        label: 'freelb',
        owner: registrantAccount.address,
        duration: REGISTRATION_TIME,
        secret: zeroHash,
        resolver: zeroAddress,
        data: [],
        reverseRecord: 0,
        referrer: zeroHash,
      }
      await commitUnderGeneralTerms(connection, controller, registration, {
        account: registrantAccount,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      await controller.write.register([registration], {
        account: registrantAccount,
        value: 0n,
      })
    })
  })

  describe('Reentrancy guard', () => {
    // A registration whose resolver is the malicious contract and whose `data`
    // is non-empty, so `register` invokes `multicallWithNodeCheck` (the re-entry
    // point) while the nonReentrant lock is held.
    const attackRegistration = (resolver: `0x${string}`) => ({
      label: 'reentrancytest',
      owner: registrantAccount.address,
      duration: REGISTRATION_TIME,
      secret: zeroHash,
      resolver,
      data: ['0x12345678' as `0x${string}`],
      reverseRecord: 0,
      referrer: zeroHash,
    })

    for (const [name, mode] of [
      ['register', 0],
      ['commit', 1],
      ['withdraw', 2],
    ] as const) {
      it(`reverts when the resolver re-enters ${name} during register`, async () => {
        const { controller } = await loadFixture()
        const attacker = await connection.viem.deployContract(
          'ReentrantResolver',
          [controller.address],
        )
        await attacker.write.setMode([mode])

        const registration = attackRegistration(attacker.address)
        await commitUnderGeneralTerms(connection, controller, registration, {
          account: registrantAccount,
        })
        await testClient.increaseTime({ seconds: 601 })
        await testClient.mine({ blocks: 1 })
        const price = await controller.read.rentPrice([
          registration.label,
          REGISTRATION_TIME,
        ])

        await expect(
          controller.write.register([registration], {
            account: registrantAccount,
            value: price.base + price.premium,
          }),
        ).toBeRevertedWithCustomError('ReentrantCall')
      })
    }

    it('still allows a normal (non-reentrant) registration', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'normalname', registrantAccount)
      expect(
        await controller.read.makeCommitment([
          {
            label: 'normalname',
            owner: registrantAccount.address,
            duration: REGISTRATION_TIME,
            secret: zeroHash,
            resolver: zeroAddress,
            data: [],
            reverseRecord: 0,
            referrer: zeroHash,
          },
        ]),
      ).toBeDefined()
    })
  })

  // ------------------------------------------------------------------
  // Issue #9: expanded branch / lifecycle coverage.
  // ------------------------------------------------------------------

  const mkReg = (over: Record<string, any> = {}) => ({
    label: 'coveragename',
    owner: registrantAccount.address,
    duration: REGISTRATION_TIME,
    secret: zeroHash,
    resolver: zeroAddress as `0x${string}`,
    data: [] as `0x${string}`[],
    reverseRecord: 0,
    referrer: zeroHash,
    ...over,
  })

  const commitWait = async (
    controller: any,
    registration: any,
    account = registrantAccount,
  ) => {
    await commitUnderGeneralTerms(connection, controller, registration, { account })
    await testClient.increaseTime({ seconds: 601 })
    await testClient.mine({ blocks: 1 })
    return controller.read.makeCommitment([registration])
  }

  const totalPrice = async (
    controller: any,
    label: string,
    duration = REGISTRATION_TIME,
  ) => {
    const p = await controller.read.rentPrice([label, duration])
    return p.base + p.premium
  }

  const deployPublicResolver = async (controller: any, ensRegistry: any) =>
    connection.viem.deployContract('PublicResolver', [
      ensRegistry.address,
      zeroAddress,
      controller.address, // trustedETHController — lets the controller write records
      zeroAddress, // trustedReverseRegistrar: unused, inert at address(0)
    ])

  describe('Commit-reveal error branches', () => {
    it('register reverts CommitmentNotFound when no commitment exists', async () => {
      const { controller } = await loadFixture()
      const registration = mkReg({ label: 'nocommit' })
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: await totalPrice(controller, 'nocommit'),
        }),
      ).toBeRevertedWithCustomError('CommitmentNotFound')
    })

    it('register reverts CommitmentTooNew before minCommitmentAge', async () => {
      const { controller } = await loadFixture()
      const registration = mkReg({ label: 'toonew' })
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], { account: registrantAccount })
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: await totalPrice(controller, 'toonew'),
        }),
      ).toBeRevertedWithCustomError('CommitmentTooNew')
    })

    it('register reverts CommitmentTooOld after maxCommitmentAge', async () => {
      const { controller } = await loadFixture()
      const registration = mkReg({ label: 'tooold' })
      const commitment = await controller.read.makeCommitment([registration])
      await controller.write.commit([commitment], { account: registrantAccount })
      await testClient.increaseTime({ seconds: 86401 }) // > maxCommitmentAge (86400)
      await testClient.mine({ blocks: 1 })
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: await totalPrice(controller, 'tooold'),
        }),
      ).toBeRevertedWithCustomError('CommitmentTooOld')
    })

    it('commit reverts UnexpiredCommitmentExists on a duplicate commit', async () => {
      const { controller } = await loadFixture()
      const commitment = await controller.read.makeCommitment([mkReg({ label: 'dup' })])
      await controller.write.commit([commitment], { account: registrantAccount })
      await expect(
        controller.write.commit([commitment], { account: registrantAccount }),
      ).toBeRevertedWithCustomError('UnexpiredCommitmentExists')
    })

    it('deletes the commitment after a successful register (replay protection)', async () => {
      const { controller } = await loadFixture()
      const registration = mkReg({ label: 'deleted' })
      const commitment = await commitWait(controller, registration)
      await controller.write.register([registration], {
        account: registrantAccount,
        value: await totalPrice(controller, 'deleted'),
      })
      expect(await controller.read.commitments([commitment])).toBe(0n)
    })
  })

  describe('Resolver / record-write branch', () => {
    it('makeCommitment reverts ResolverRequiredWhenDataSupplied (data, no resolver)', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.read.makeCommitment([mkReg({ data: ['0x12345678'] })]),
      ).toBeRevertedWithCustomError('ResolverRequiredWhenDataSupplied')
    })

    it('makeCommitment reverts ReverseRecordNotSupported for any reverse bit', async () => {
      const { controller } = await loadFixture()
      // this deployment runs no reverse registrar, so the upstream struct field
      // is refused rather than silently dropped — with or without a resolver
      for (const bit of [1, 2, 3]) {
        await expect(
          controller.read.makeCommitment([mkReg({ reverseRecord: bit })]),
        ).toBeRevertedWithCustomError('ReverseRecordNotSupported')
      }
    })

    it('registers with a resolver and empty data (sets the resolver in the registry)', async () => {
      const { controller, ensRegistry } = await loadFixture()
      const resolver = await deployPublicResolver(controller, ensRegistry)
      const registration = mkReg({ label: 'resolvonly', resolver: resolver.address })
      await commitWait(controller, registration)
      await controller.write.register([registration], {
        account: registrantAccount,
        value: await totalPrice(controller, 'resolvonly'),
      })
      const node = namehash('resolvonly.testing')
      expect((await ensRegistry.read.resolver([node])).toLowerCase()).toBe(
        resolver.address.toLowerCase(),
      )
      expect((await ensRegistry.read.owner([node])).toLowerCase()).toBe(
        registrantAccount.address.toLowerCase(),
      )
    })

    it('registers with a resolver and writes a record via multicallWithNodeCheck', async () => {
      const { controller, ensRegistry } = await loadFixture()
      const resolver = await deployPublicResolver(controller, ensRegistry)
      const node = namehash('resolvdata.testing')
      const { encodeFunctionData } = await import('viem')
      const setAddrAbi = [
        {
          type: 'function',
          name: 'setAddr',
          stateMutability: 'nonpayable',
          inputs: [{ type: 'bytes32' }, { type: 'address' }],
          outputs: [],
        },
      ] as const
      const addrAbi = [
        {
          type: 'function',
          name: 'addr',
          stateMutability: 'view',
          inputs: [{ type: 'bytes32' }],
          outputs: [{ type: 'address' }],
        },
      ] as const
      const data = encodeFunctionData({
        abi: setAddrAbi,
        functionName: 'setAddr',
        args: [node, registrantAccount.address],
      })
      const registration = mkReg({ label: 'resolvdata', resolver: resolver.address, data: [data] })
      await commitWait(controller, registration)
      await controller.write.register([registration], {
        account: registrantAccount,
        value: await totalPrice(controller, 'resolvdata'),
      })
      const stored = (await publicClient.readContract({
        address: resolver.address,
        abi: addrAbi,
        functionName: 'addr',
        args: [node],
      })) as string
      expect(stored.toLowerCase()).toBe(registrantAccount.address.toLowerCase())
    })

    for (const [name, bit] of [
      ['ETHEREUM', 1],
      ['DEFAULT', 2],
      ['both', 3],
    ] as const) {
      it(`refuses a registration carrying the ${name} reverse bit`, async () => {
        const { controller, ensRegistry } = await loadFixture()
        const resolver = await deployPublicResolver(controller, ensRegistry)
        await expect(
          controller.read.makeCommitment([
            mkReg({
              label: `rev${bit}name`,
              resolver: resolver.address,
              reverseRecord: bit,
            }),
          ]),
        ).toBeRevertedWithCustomError('ReverseRecordNotSupported')
      })
    }
  })

  describe('Renew', () => {
    it('renews a name and extends its expiry', async () => {
      const { controller, baseRegistrar } = await loadFixture()
      await commitAndRegister(controller, 'renewme', registrantAccount)
      await passDisputePeriod(connection)
      const id = BigInt(labelhash('renewme'))
      const before = await baseRegistrar.read.nameExpires([id])
      const price = await controller.read.rentPrice(['renewme', RENEWAL_TIME])
      await acceptGeneralTermsForRenewal(connection, controller, 'renewme', RENEWAL_TIME, {
        account: registrantAccount,
      })
      await controller.write.renew(['renewme', RENEWAL_TIME, zeroHash], {
        account: registrantAccount,
        value: price.base,
      })
      expect((await baseRegistrar.read.nameExpires([id])) > before).toBe(true)
    })

    it('renew refuses one day short of a year', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'shortrenew', registrantAccount)
      const short = 365n * DAY - DAY
      const price = await controller.read.rentPrice(['shortrenew', short])
      await expect(
        controller.write.renew(['shortrenew', short, zeroHash], {
          account: registrantAccount,
          value: price.base,
        }),
      ).toBeRevertedWithCustomError('DurationTooShort')
    })

    it('renew accepts a year, which is too short to register with', async () => {
      const { controller, baseRegistrar } = await loadFixture()
      await commitAndRegister(controller, 'yearrenew', registrantAccount)
      await passDisputePeriod(connection)
      const id = BigInt(labelhash('yearrenew'))
      const before = await baseRegistrar.read.nameExpires([id])
      const year = 365n * DAY
      const price = await controller.read.rentPrice(['yearrenew', year])
      await acceptGeneralTermsForRenewal(connection, controller, 'yearrenew', year, {
        account: registrantAccount,
      })
      await controller.write.renew(['yearrenew', year, zeroHash], {
        account: registrantAccount,
        value: price.base,
      })
      expect((await baseRegistrar.read.nameExpires([id])) - before).toBe(year)
    })

    it('renew reverts InsufficientValue when underpaid', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'renewpoor', registrantAccount)
      const price = await controller.read.rentPrice(['renewpoor', REGISTRATION_TIME])
      await expect(
        controller.write.renew(['renewpoor', REGISTRATION_TIME, zeroHash], {
          account: registrantAccount,
          value: price.base > 0n ? price.base - 1n : 0n,
        }),
      ).toBeRevertedWithCustomError('InsufficientValue')
    })

    it('renews a name during the grace period', async () => {
      const { controller, baseRegistrar } = await loadFixture()
      await commitAndRegister(controller, 'graceful', registrantAccount)
      const id = BigInt(labelhash('graceful'))
      const before = await baseRegistrar.read.nameExpires([id])
      await testClient.increaseTime({ seconds: Number(REGISTRATION_TIME) + Number(DAY) })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice(['graceful', REGISTRATION_TIME])
      await acceptGeneralTermsForRenewal(connection, controller, 'graceful', REGISTRATION_TIME, {
        account: registrantAccount,
      })
      await controller.write.renew(['graceful', REGISTRATION_TIME, zeroHash], {
        account: registrantAccount,
        value: price.base,
      })
      expect((await baseRegistrar.read.nameExpires([id])) > before).toBe(true)
    })

    it('refunds excess value on renew', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'renewexcess', registrantAccount)
      await passDisputePeriod(connection)
      const balBefore = await publicClient.getBalance({ address: controller.address })
      const price = await controller.read.rentPrice(['renewexcess', RENEWAL_TIME])
      await acceptGeneralTermsForRenewal(connection, controller, 'renewexcess', RENEWAL_TIME, {
        account: registrantAccount,
      })
      await controller.write.renew(['renewexcess', RENEWAL_TIME, zeroHash], {
        account: registrantAccount,
        value: price.base + 12345n,
      })
      const balAfter = await publicClient.getBalance({ address: controller.address })
      expect(balAfter - balBefore).toBe(price.base)
    })

    it('renew reverts NameReserved on a now-reserved name', async () => {
      const { controller, namePolicy } = await loadFixture()
      await namePolicy.write.addCommunityNames([['reservedrenew']], { account: ownerAccount })
      await commitAndRegister(
        controller,
        'reservedrenew',
        registrantAccount,
        REGISTRATION_TIME,
        commitUnderCommunityTerms,
      )
      await namePolicy.write.addReservedNames([['reservedrenew'], TRADEMARK], { account: ownerAccount })
      const price = await controller.read.rentPrice(['reservedrenew', RENEWAL_TIME])
      await expect(
        controller.write.renew(['reservedrenew', RENEWAL_TIME, zeroHash], {
          account: registrantAccount,
          value: price.base,
        }),
      ).toBeRevertedWithCustomError('NameReserved')
    })
  })

  describe('Maximum duration', () => {
    it('register accepts exactly three years', async () => {
      const { controller, baseRegistrar } = await loadFixture()
      const registration = mkReg({ label: 'threeyears', duration: 1095n * DAY })
      await commitWait(controller, registration)
      await controller.write.register([registration], {
        account: registrantAccount,
        value: await totalPrice(controller, 'threeyears', 1095n * DAY),
      })
      const tokenOwner = await baseRegistrar.read.ownerOf([
        BigInt(labelhash('threeyears')),
      ])
      expect(tokenOwner.toLowerCase()).toBe(
        registrantAccount.address.toLowerCase(),
      )
    })

    it('register refuses a day over three years', async () => {
      const { controller } = await loadFixture()
      const registration = mkReg({ label: 'toolongname', duration: 1096n * DAY })
      await commitWait(controller, registration)
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: await totalPrice(controller, 'toolongname', 1096n * DAY),
        }),
      ).toBeRevertedWithCustomError('DurationTooLong')
    })

    it('registerReserved accepts eleven years and refuses a day more', async () => {
      const { namePolicy } = await loadFixture()
      await namePolicy.write.addReservedNames([['brandname'], TRADEMARK], {
        account: ownerAccount,
      })
      await expect(
        namePolicy.write.registerReserved(
          ['brandname', registrantAccount.address, 4016n * DAY],
          { account: ownerAccount },
        ),
      ).toBeRevertedWithCustomError('DurationTooLong')
      await namePolicy.write.registerReserved(
        ['brandname', registrantAccount.address, 4015n * DAY],
        { account: ownerAccount },
      )
    })

    it('renew refuses to push the expiry more than three years out', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'farrenew', registrantAccount)
      await passDisputePeriod(connection)
      const duration = RENEWAL_TIME + MIN_DISPUTE_DAYS * DAY + DAY
      const price = await controller.read.rentPrice(['farrenew', duration])
      await acceptGeneralTermsForRenewal(connection, controller, 'farrenew', duration, {
        account: registrantAccount,
      })
      await expect(
        controller.write.renew(['farrenew', duration, zeroHash], {
          account: registrantAccount,
          value: price.base,
        }),
      ).toBeRevertedWithCustomError('DurationTooLong')
    })
  })

  describe('Misc branch coverage', () => {
    it('refunds excess value on register', async () => {
      const { controller } = await loadFixture()
      const registration = mkReg({ label: 'regexcess' })
      await commitWait(controller, registration)
      const total = await totalPrice(controller, 'regexcess')
      await controller.write.register([registration], {
        account: registrantAccount,
        value: total + 99999n,
      })
      expect(await publicClient.getBalance({ address: controller.address })).toBe(total)
    })

    it('withdraw succeeds with a zero balance', async () => {
      const { controller } = await loadFixture()
      await controller.write.setBeneficiary([ownerAccount.address], {
        account: ownerAccount,
      })
      expect(await publicClient.getBalance({ address: controller.address })).toBe(0n)
      await controller.write.withdraw([0n], { account: ownerAccount })
      expect(await publicClient.getBalance({ address: controller.address })).toBe(0n)
    })

    it('rejects non-owner removeReservedNames', async () => {
      const { namePolicy } = await loadFixture()
      await expect(
        namePolicy.write.removeReservedNames([['simplex']], { account: registrantAccount }),
      ).toBeRevertedWithCustomError('NotOwner')
    })

    it('renounceOwnership leaves no owner and locks admin functions', async () => {
      const { controller } = await loadFixture()
      await controller.write.renounceOwnership({ account: ownerAccount })
      expect((await controller.read.owner()).toLowerCase()).toBe(zeroAddress)
      await expect(
        controller.write.setMinCharLength([5], { account: ownerAccount }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
    })

    it('supportsInterface: ERC-165 + IETHRegistrarController true, unknown false', async () => {
      const { controller } = await loadFixture()
      const { toFunctionSelector } = await import('viem')
      const sigs = [
        'rentPrice(string,uint256)',
        'available(string)',
        'makeCommitment((string,address,uint256,bytes32,address,bytes[],uint8,bytes32))',
        'commit(bytes32)',
        'register((string,address,uint256,bytes32,address,bytes[],uint8,bytes32))',
        'renew(string,uint256,bytes32)',
      ]
      let acc = 0n
      for (const s of sigs) acc ^= BigInt(toFunctionSelector(s))
      const controllerId = ('0x' + acc.toString(16).padStart(8, '0')) as `0x${string}`
      expect(await controller.read.supportsInterface([controllerId])).toBe(true)
      expect(await controller.read.supportsInterface(['0x01ffc9a7'])).toBe(true) // ERC-165
      expect(await controller.read.supportsInterface(['0xffffffff'])).toBe(false)
    })
  })

  describe('Premium pricing (ExponentialPremiumPriceOracle)', () => {
    it('charges a premium for a recently-expired name', async () => {
      const { controller, dummyOracle } = await loadFixture()
      const premiumOracle = await connection.viem.deployContract(
        'ExponentialPremiumPriceOracle',
        [dummyOracle.address, [0n, 0n, 4n, 2n, 1n], 100000000000000000000000000n, 21n],
      )
      await controller.write.setPriceOracle([premiumOracle.address], { account: ownerAccount })
      await commitAndRegister(controller, 'premiumname', registrantAccount)
      await testClient.increaseTime({
        seconds: Number(REGISTRATION_TIME) + Number(GRACE_PERIOD) + 60,
      })
      await testClient.mine({ blocks: 1 })
      const price = await controller.read.rentPrice(['premiumname', REGISTRATION_TIME])
      expect(price.premium > 0n).toBe(true)
    })
  })

  describe('Branch gap-fill (full coverage)', () => {
    const depsFrom = (f: any) => ({
      base: f.baseRegistrar.address,
      prices: f.priceOracle.address,
      minCommitmentAge: 600n,
      maxCommitmentAge: 86400n,
      ens: f.ensRegistry.address,
      config: {
        tldNode: namehash('testing'),
        tldSuffix: '.testing',
        minCharLength: 6,
        smpxNft: f.mockNft.address,
        nftGateEnabled: true,
      },
      ownerAddress: ownerAccount.address,
    })

    it('initialize reverts MaxCommitmentAgeTooLow when max <= min', async () => {
      const f = await loadFixture()
      await expect(
        deploySimplexControllerProxy({
          ...depsFrom(f),
          minCommitmentAge: 600n,
          maxCommitmentAge: 600n, // max <= min
        }),
      ).rejects.toThrow()
    })

    it('makeCommitment reverts DurationTooShort below MIN_REGISTRATION_DURATION', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.read.makeCommitment([mkReg({ duration: 1n })]),
      ).toBeRevertedWithCustomError('DurationTooShort')
    })

    it('makeCommitment refuses one day short of two years', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.read.makeCommitment([mkReg({ duration: 730n * DAY - DAY })]),
      ).toBeRevertedWithCustomError('DurationTooShort')
    })

    it('makeCommitment accepts exactly two years', async () => {
      const { controller } = await loadFixture()
      await expect(
        controller.read.makeCommitment([mkReg({ duration: 730n * DAY })]),
      ).resolves.toBeDefined()
    })

    it('register reverts NameNotAvailable for an already-registered name', async () => {
      const { controller } = await loadFixture()
      await commitAndRegister(controller, 'takenname', registrantAccount)
      const registration = mkReg({ label: 'takenname' })
      await commitWait(controller, registration)
      await expect(
        controller.write.register([registration], {
          account: registrantAccount,
          value: await totalPrice(controller, 'takenname'),
        }),
      ).toBeRevertedWithCustomError('NameNotAvailable')
    })

    it('owner can recover ERC-20 tokens sent to the contract by mistake', async () => {
      const { controller } = await loadFixture()
      const token = await connection.viem.deployContract('MockERC20', [
        'Token',
        'TKN',
        [controller.address],
      ])
      const bal = await token.read.balanceOf([controller.address])
      expect(bal > 0n).toBe(true)
      await controller.write.recoverFunds([token.address, registrantAccount.address, bal], {
        account: ownerAccount,
      })
      expect(await token.read.balanceOf([registrantAccount.address])).toBe(bal)
      expect(await token.read.balanceOf([controller.address])).toBe(0n)
    })

    it('rejects non-owner recoverFunds', async () => {
      const { controller } = await loadFixture()
      const token = await connection.viem.deployContract('MockERC20', ['Token', 'TKN', []])
      await expect(
        controller.write.recoverFunds([token.address, registrantAccount.address, 1n], {
          account: registrantAccount,
        }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
    })

    it('withdraw reverts TransferFailed when the beneficiary rejects ETH', async () => {
      const f = await loadFixture()
      const rejecter = await connection.viem.deployContract('RejectEther', [])
      const { controller } = await deploySimplexControllerProxy({
        ...depsFrom(f),
        ownerAddress: ownerAccount.address,
      })
      await controller.write.setBeneficiary([rejecter.address], {
        account: ownerAccount,
      })
      await testClient.setBalance({
        address: controller.address,
        value: 1_000_000_000_000_000_000n,
      })
      await expect(
        controller.write.withdraw([1_000_000_000_000_000_000n], { account: ownerAccount }),
      ).toBeRevertedWithCustomError('TransferFailed')
    })

    it('register reverts TransferFailed when the refund recipient rejects ETH', async () => {
      const { controller, mockNft } = await loadFixture()
      const rejecter = await connection.viem.deployContract('RejectEther', [])
      await mockNft.write.mint([rejecter.address])
      await testClient.impersonateAccount({ address: rejecter.address })
      await testClient.setBalance({
        address: rejecter.address,
        value: 10_000_000_000_000_000_000n,
      })
      const registration = mkReg({ label: 'refundfail', owner: rejecter.address })
      await commitUnderGeneralTerms(connection, controller, registration, {
        account: rejecter.address,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const total = await totalPrice(controller, 'refundfail')
      await expect(
        controller.write.register([registration], {
          account: rejecter.address,
          value: total + 1_000_000n, // excess → refund fails
        }),
      ).toBeRevertedWithCustomError('TransferFailed')
    })

    it('renew reverts TransferFailed when the refund recipient rejects ETH', async () => {
      const { controller, mockNft } = await loadFixture()
      const rejecter = await connection.viem.deployContract('RejectEther', [])
      await mockNft.write.mint([rejecter.address])
      await testClient.impersonateAccount({ address: rejecter.address })
      await testClient.setBalance({
        address: rejecter.address,
        value: 10_000_000_000_000_000_000n,
      })
      const registration = mkReg({ label: 'renewfail', owner: rejecter.address })
      await commitUnderGeneralTerms(connection, controller, registration, {
        account: rejecter.address,
      })
      await testClient.increaseTime({ seconds: 601 })
      await testClient.mine({ blocks: 1 })
      const total = await totalPrice(controller, 'renewfail')
      await controller.write.register([registration], {
        account: rejecter.address,
        value: total, // exact — no refund, so register succeeds
      })
      await passDisputePeriod(connection)
      const price = await controller.read.rentPrice(['renewfail', RENEWAL_TIME])
      await acceptGeneralTermsForRenewal(connection, controller, 'renewfail', RENEWAL_TIME, {
        account: rejecter.address,
      })
      await expect(
        controller.write.renew(['renewfail', RENEWAL_TIME, zeroHash], {
          account: rejecter.address,
          value: price.base + 1_000_000n, // excess → refund fails
        }),
      ).toBeRevertedWithCustomError('TransferFailed')
    })
  })
})
