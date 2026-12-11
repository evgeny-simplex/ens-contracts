import hre from 'hardhat'
import {
  encodePacked,
  getAddress,
  keccak256,
  labelhash,
  namehash,
  zeroAddress,
  zeroHash,
} from 'viem'
import { describe, expect, it } from 'vitest'

import {
  deployBehindProxy,
  implementationOf,
  signIntent,
} from './fixtures/namesV2.js'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const [
  deployerClient,
  baseRegistrarClient,
  adminClient,
  aliceClient,
  bobClient,
] = await connection.viem.getWalletClients()
const deployer = deployerClient.account
const baseRegistrar = baseRegistrarClient.account
const admin = adminClient.account
const alice = aliceClient.account
const bob = bobClient.account

const TLD_NODE = namehash('testing')
const ALICE_NODE = namehash('alice.testing')
const MANY_NODE = namehash('many.testing')
const OLD_NODE = namehash('old.testing')
const FAR_FUTURE = 2n ** 64n
const KEY = 'simplex.contact'
const NESTED = [
  ['help', 'support'],
  ['team', 'support'],
  ['mobile', 'work'],
] as const
const MANY = ['one', 'two', 'three', 'four', 'five', 'six', 'seven']

const subnode = (parent: `0x${string}`, label: string) =>
  keccak256(encodePacked(['bytes32', 'bytes32'], [parent, labelhash(label)]))

const TRACKED = [
  ALICE_NODE,
  MANY_NODE,
  OLD_NODE,
  ...NESTED.flatMap(([parent, child]) => [
    subnode(ALICE_NODE, parent),
    subnode(subnode(ALICE_NODE, parent), child),
  ]),
  ...MANY.map((label) => subnode(MANY_NODE, label)),
  subnode(OLD_NODE, 'pay'),
]

async function fixture() {
  const ensRegistry = await connection.viem.deployContract('ENSRegistry', [])
  await ensRegistry.write.setSubnodeOwner([
    zeroHash,
    labelhash('testing'),
    deployer.address,
  ])
  for (const label of ['alice', 'many', 'old'])
    await ensRegistry.write.setSubnodeOwner([
      TLD_NODE,
      labelhash(label),
      alice.address,
    ])

  const { contract: deployed, proxyAdmin } = await deployBehindProxy(
    connection,
    'SubnameRegistrarV2_2',
    [ensRegistry.address, baseRegistrar.address],
    admin.address,
  )
  const resolver = await connection.viem.deployContract('SimplexResolver', [
    ensRegistry.address,
    deployed.address,
    zeroAddress,
    zeroAddress,
  ])
  await deployed.write.setResolver([resolver.address])
  for (const node of [ALICE_NODE, MANY_NODE, OLD_NODE])
    await deployed.write.onExpiryChanged([node, FAR_FUTURE], {
      account: baseRegistrar,
    })
  for (const account of [alice, bob])
    await ensRegistry.write.setApprovalForAll([deployed.address, true], {
      account,
    })

  for (const [parent, child] of NESTED) {
    await deployed.write.createSubname([ALICE_NODE, parent], { account: alice })
    await deployed.write.createSubname([subnode(ALICE_NODE, parent), child], {
      account: alice,
    })
  }
  await resolver.write.setText(
    [subnode(subnode(ALICE_NODE, 'team'), 'support'), KEY, 'smp://alice'],
    { account: alice },
  )

  for (const label of MANY.slice(0, -1))
    await deployed.write.createSubname([MANY_NODE, label], { account: alice })
  const create = {
    parentNode: MANY_NODE,
    label: MANY[MANY.length - 1],
    nonce: 0n,
    deadline: FAR_FUTURE,
  }
  await deployed.write.createSubnameWithSig(
    [
      create.parentNode,
      create.label,
      create.nonce,
      create.deadline,
      await signIntent(
        publicClient,
        aliceClient,
        'SimplexSubnames',
        deployed.address,
        'CreateSubname',
        create,
      ),
    ],
    { account: bob },
  )

  await deployed.write.createSubname([OLD_NODE, 'pay'], { account: alice })
  await deployed.write.onReregister([OLD_NODE], { account: baseRegistrar })

  const candidate = await connection.viem.deployContract('SubnameRegistrar', [
    ensRegistry.address,
    baseRegistrar.address,
  ])
  return { ensRegistry, deployed, proxyAdmin, resolver, candidate }
}
const load = () => connection.networkHelpers.loadFixture(fixture)
type Fixture = Awaited<ReturnType<typeof fixture>>

async function upgrade(f: Fixture) {
  await f.proxyAdmin.write.upgradeAndCall(
    [f.deployed.address, f.candidate.address, '0x'],
    { account: admin },
  )
  expect(await implementationOf(connection, f.deployed.address)).toBe(
    getAddress(f.candidate.address),
  )
  return connection.viem.getContractAt('SubnameRegistrar', f.deployed.address)
}

async function upgraded() {
  const f = await load()
  return { ...f, subnames: await upgrade(f) }
}

async function storedState(
  subnames: Fixture['deployed'] | Awaited<ReturnType<typeof upgrade>>,
) {
  const tracked = async (node: `0x${string}`) => ({
    parentOf: await subnames.read.parentOf([node]),
    generationAt: await subnames.read.generationAt([node]),
    generation: await subnames.read.generation([node]),
    expiryOf: await subnames.read.expiryOf([node]),
    childIndexed: await subnames.read.childIndexed([node]),
    children: await subnames.read.getChildren([node, 0n, 100n]),
    ownerOf: await subnames.read.ownerOf([BigInt(node)]),
  })
  const labels = [...new Set([...NESTED.flat(), ...MANY, 'pay'])]
  return {
    resolver: await subnames.read.resolver(),
    nonces: await subnames.read.nonces([alice.address]),
    labelOf: await Promise.all(
      labels.map((label) => subnames.read.labelOf([labelhash(label)])),
    ),
    nodes: await Promise.all(TRACKED.map(tracked)),
  }
}

const transferToBob = ({ ensRegistry }: Fixture) =>
  ensRegistry.write.setSubnodeOwner([TLD_NODE, labelhash('alice'), bob.address])

describe('the upgrade of SubnameRegistrar from simplex-mainnet-v2.2', () => {
  it('every stored value is unchanged by the upgrade', async () => {
    const f = await load()
    const before = await storedState(f.deployed)
    expect(before.resolver).toBe(getAddress(f.resolver.address))
    expect(before.nonces).toBe(1n)
    expect(await f.deployed.read.childrenLength([MANY_NODE])).toBe(
      BigInt(MANY.length),
    )
    expect(await f.deployed.read.generation([OLD_NODE])).toBe(1n)
    expect(
      await f.deployed.read.ownerOf([
        BigInt(subnode(subnode(ALICE_NODE, 'team'), 'support')),
      ]),
    ).toBe(getAddress(alice.address))

    const subnames = await upgrade(f)
    expect(await storedState(subnames)).toEqual(before)
  })

  describe('after the upgrade', () => {
    it('a name with seven subnames keeps them, and a new one reverts until it has four', async () => {
      const { subnames } = await upgraded()
      for (const label of MANY)
        expect(
          await subnames.read.ownerOf([BigInt(subnode(MANY_NODE, label))]),
        ).toBe(getAddress(alice.address))
      const create = (label: string) =>
        subnames.write.createSubname([MANY_NODE, label], { account: alice })

      await expect(create('eight'))
        .toBeRevertedWithCustomError('TooManySubnames')
        .withArgs([5n])
      await create('one')
      for (const label of ['one', 'two', 'three'])
        await subnames.write.deleteSubname([MANY_NODE, label], {
          account: alice,
        })
      await create('eight')
      expect(await subnames.read.childrenLength([MANY_NODE])).toBe(5n)
      await expect(create('nine')).toBeRevertedWithCustomError(
        'TooManySubnames',
      )
    })

    it('a subname of a subname keeps its records, follows the 2LD and is deleted', async () => {
      const f = await upgraded()
      const team = subnode(ALICE_NODE, 'team')
      const support = subnode(team, 'support')
      expect(await f.resolver.read.text([support, KEY])).toBe('smp://alice')

      await transferToBob(f)
      expect(await f.subnames.read.ownerOf([BigInt(support)])).toBe(
        getAddress(bob.address),
      )
      await f.subnames.write.deleteSubname([team, 'support'], { account: bob })
      expect(await f.ensRegistry.read.owner([support])).toBe(zeroAddress)
      expect(await f.resolver.read.text([support, KEY])).toBe('')
    })

    it('a new subname under a subname reverts', async () => {
      const { subnames } = await upgraded()
      await expect(
        subnames.write.createSubname([subnode(ALICE_NODE, 'team'), 'other'], {
          account: alice,
        }),
      ).toBeRevertedWithCustomError('NestedSubname')
    })

    it("a previous holder's subname is purged", async () => {
      const { subnames } = await upgraded()
      await subnames.write.purge([OLD_NODE, [labelhash('pay')]], {
        account: bob,
      })
      expect(await subnames.read.childrenLength([OLD_NODE])).toBe(0n)
      expect(await subnames.read.childIndexed([subnode(OLD_NODE, 'pay')])).toBe(
        false,
      )
    })

    it('a pulled-out subname and everything under it stop counting, and re-creating it does not restore the subtree', async () => {
      const f = await upgraded()
      const help = subnode(ALICE_NODE, 'help')
      const support = subnode(help, 'support')
      await f.ensRegistry.write.setSubnodeOwner(
        [ALICE_NODE, labelhash('help'), alice.address],
        { account: alice },
      )
      await transferToBob(f)
      expect(await f.subnames.read.ownerOf([BigInt(help)])).toBe(zeroAddress)
      expect(await f.subnames.read.ownerOf([BigInt(support)])).toBe(zeroAddress)

      await f.subnames.write.createSubname([ALICE_NODE, 'help'], {
        account: bob,
      })
      expect(await f.subnames.read.ownerOf([BigInt(help)])).toBe(
        getAddress(bob.address),
      )
      expect(await f.subnames.read.ownerOf([BigInt(support)])).toBe(zeroAddress)
    })

    it('re-creating a deleted middle subname does not restore its old children, and purge retires them', async () => {
      const f = await upgraded()
      const team = subnode(ALICE_NODE, 'team')
      const support = subnode(team, 'support')
      await f.subnames.write.deleteSubname([ALICE_NODE, 'team'], {
        account: alice,
      })
      await transferToBob(f)

      await f.subnames.write.createSubname([ALICE_NODE, 'team'], {
        account: bob,
      })
      expect(await f.subnames.read.ownerOf([BigInt(support)])).toBe(zeroAddress)

      await f.subnames.write.purge([team, [labelhash('support')]], {
        account: bob,
      })
      expect(await f.ensRegistry.read.owner([support])).toBe(zeroAddress)
      expect(await f.resolver.read.text([support, KEY])).toBe('')
    })

    it('re-running createSubname on a live subname keeps its records and children', async () => {
      const f = await upgraded()
      const mobile = subnode(ALICE_NODE, 'mobile')
      const work = subnode(mobile, 'work')
      await f.resolver.write.setText([mobile, KEY, 'smp://alice'], {
        account: alice,
      })

      await f.subnames.write.createSubname([ALICE_NODE, 'mobile'], {
        account: alice,
      })
      expect(await f.resolver.read.text([mobile, KEY])).toBe('smp://alice')
      expect(await f.subnames.read.ownerOf([BigInt(work)])).toBe(
        getAddress(alice.address),
      )
    })
  })
})
