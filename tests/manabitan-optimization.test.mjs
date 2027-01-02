// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { installManabitanOptimizationWaiter, observeManabitanStorage } from '../bench/adapters/manabitan-optimization.mjs'
import { maintenanceReceiptRevisions } from '../lib/manabitan-maintenance.mjs'

const projects = JSON.parse(await readFile(new URL('../bench/projects.json', import.meta.url), 'utf8'))
const revision = projects.find(project => project.id === 'manabitan').revision
const legacyRevision = '67d2f09380ba42b75d699249bdacda90766807b8'
const waiterKey = '__yomitanBenchmarkWaitForManabitanOptimization'

function install(t, sourceRevision) {
  installManabitanOptimizationWaiter(sourceRevision)
  t.after(() => { delete globalThis[waiterKey] })
  return globalThis[waiterKey]
}

test('a successful content lookup does not certify optimization completion or trigger a warmup', async t => {
  const verify = install(t, legacyRevision)
  const params = { text: '日本', details: {}, optionsContext: { index: 0 } }
  const result = { dictionaryEntries: [{ headwords: [{ term: '日本' }] }] }
  let requests = 0
  const response = await verify(async (action, request) => {
    requests++
    assert.equal(action, 'termsFind')
    assert.equal(request, params)
    return result
  }, params)
  assert.equal(requests, 1)
  assert.deepEqual(response, {
    result, optimizationUnavailableReason: 'Manabitan production does not expose completion and outcome for queued lookup warming and refresh retries.',
  })
})

test('an unreviewed revision leaves timing and verification available but cannot publish storage', async t => {
  const verify = install(t, 'unknown')
  const response = await verify(async () => ({}), { text: '日本' })
  assert.match(response.optimizationUnavailableReason, /has not been verified/)
  await assert.rejects(verify(async () => { throw new Error('runtime unavailable') }, {}), /runtime unavailable/)
})

const ready = {
  dictionaryTitle: 'JMdict', generationId: 'generation-1',
  strategyVersion: 'fastcover-f18-level3-16k-w64k-v3-raw-entry', phase: 'completed',
  indexReady: true, backendPending: false, workerPending: false, lookupWarmError: null,
}
const params = { dictionaryTitle: 'JMdict', generationId: 'generation-1', pollMs: 1, timeoutMs: 1000 }

test('the selected Manabitan source stays pinned to production while development receipts remain reviewed', () => {
  assert.equal(revision, legacyRevision)
  assert.equal(maintenanceReceiptRevisions.has(revision), false)
  assert.equal(maintenanceReceiptRevisions.has('cbad99f4c8c46ec3a6e324b2311e9d398da929ae'), true)
  assert.equal(maintenanceReceiptRevisions.has('5cc93d53921ba8ffb6a5dd0a2d1b95285d97d29b'), true)
  assert.equal(maintenanceReceiptRevisions.has('80cb3f13bdebea8db1b47a00b89665c4cbf6020a'), true)
  assert.equal(maintenanceReceiptRevisions.has('d5d0f655600a0fcf9156814d53e2f4d9e1375be0'), true)
  assert.equal(maintenanceReceiptRevisions.has('e50297c5bbdb2e24f994f9140587cfea0ca8372a'), true)
  assert.equal(maintenanceReceiptRevisions.has('2de4e473ac71afb978c5c88010d84db61a1ad127'), true)
  assert.equal(maintenanceReceiptRevisions.has('06c0f6bc1abecd8d627ea0be8c727fc0ba29635b'), true)
  assert.equal(maintenanceReceiptRevisions.has('bc79e8443015c7679eb48f528023edf1b555018e'), true)
  assert.equal(maintenanceReceiptRevisions.has('f9d01f9ddb4672ffec3ea594b157f14358e755f9'), true)
  assert.equal(maintenanceReceiptRevisions.has('94d4f1fd82306ecaea7e833884c8f9224796f166'), true)
  assert.equal(maintenanceReceiptRevisions.has('8b18a3067bfbe03e75ad916b5af24825f82b3fdb'), true)
  assert.equal(maintenanceReceiptRevisions.has('226999136c4db231f4c22a77035abc16c27bc267'), true)
  assert.equal(maintenanceReceiptRevisions.has('6a2a6acbee4b6bc76b93c7cbdfed04eae20baa50'), true)
  assert.equal(maintenanceReceiptRevisions.has('75c3579f73ef5ebeaafb3e43f52969f45f263c85'), true)
  assert.equal(maintenanceReceiptRevisions.has('19765954b12c851e393a0b710c19efabdd0b2acf'), true)
  assert.equal(maintenanceReceiptRevisions.has('dc48dc538551bdf06ce6541bf8cf8f69aea6ad2a'), true)
  assert.equal(maintenanceReceiptRevisions.has('c0c9bd8d3aac9cca6e4cb75e163a686e0090b363'), true)
  assert.equal(maintenanceReceiptRevisions.has('0b6ac793d4f068329e9e32722e16c5aa920f5b38'), true)
  assert.equal(maintenanceReceiptRevisions.has('d4c46a99af0c120b245f84d3bcb19ecc63d0273b'), true)
  assert.equal(maintenanceReceiptRevisions.has('ee0692463d5b2133baa33b4e110fde4c07eba6f0'), true)
  assert.equal(maintenanceReceiptRevisions.has('2f262db5317cd9a7d65c1bd4b3acd4799c36f684'), true)
  assert.equal(maintenanceReceiptRevisions.has('e5a63bf3934e9d54b2db2b6c7e13a6b53198692e'), true)
  assert.equal(maintenanceReceiptRevisions.has('4aecc94def08d37b67031fdd30cacbf714893a89'), true)
  assert.equal(maintenanceReceiptRevisions.has('bcee2c4b03080634b3c7401e2868ee4b18a8aae9'), true)
  assert.equal(maintenanceReceiptRevisions.has('fd72ae0cfc211b38d7e4253f2417d9a66e146641'), true)
  assert.equal(maintenanceReceiptRevisions.has('dafc020e9a50cacc47c0e0937ae14cddd740fba2'), true)
  assert.equal(maintenanceReceiptRevisions.has('fe0455bfecc9bdaeece68a8748d72f4fbe57099c'), true)
  assert.equal(maintenanceReceiptRevisions.has('6b308664e8690bcff04d4b8f8724810eb818c008'), true)
  assert.equal(maintenanceReceiptRevisions.has('a73f66d9935c390d21d467addcf87318d5d13f13'), true)
  assert.equal(maintenanceReceiptRevisions.has('ca516950ed6918d1f158f8ff5001120e9046f331'), true)
  assert.equal(maintenanceReceiptRevisions.has('5a3107a04819c2e7b98c343c60f8667b00525507'), true)
  assert.equal(maintenanceReceiptRevisions.has('1e4c397c40add3310f1eec8a4bb208e0fa43ed7f'), true)
  assert.equal(maintenanceReceiptRevisions.has('82ae821a1f262a7df9cb8a225ef7330cdeecb32f'), true)
  assert.equal(maintenanceReceiptRevisions.has('11d7bdc2c264e5579d2aa44694a3b8a5027b5e7b'), true)
  assert.equal(maintenanceReceiptRevisions.has('0e62e55244dde5b5fb7a613832ce1e8e3dfd4bb6'), true)
  assert.equal(maintenanceReceiptRevisions.has('a300cd78e99f897fe36f15306ea85f079f4bd123'), true)
  assert.equal(maintenanceReceiptRevisions.has('a5c27f858f552539a8f6a5c49ffb4b271303c7ae'), true)
  assert.equal(maintenanceReceiptRevisions.has('9cacc59f8e6604596536cddfdbaccdbc7095648b'), true)
  assert.equal(maintenanceReceiptRevisions.has('0a9e3d418b2aa9b30ec2101162824f5e7b9b8f7b'), true)
  assert.equal(maintenanceReceiptRevisions.has('b16cadff1432029b6f77597435d3b6ed940bbf82'), true)
  assert.equal(maintenanceReceiptRevisions.has('880aad352364897da5331c1f96b51ce5eb458763'), true)
  assert.equal(maintenanceReceiptRevisions.has('e7a1f359768f8a9480ae529cb6b4d78b902946cc'), true)
  assert.equal(maintenanceReceiptRevisions.has('8beea4b175361edd0d7e1114d3f112c59ce5ba3a'), true)
  assert.equal(maintenanceReceiptRevisions.has('da24eff0e1be276b2a033b60f2f9838c9353c712'), true)
  assert.equal(maintenanceReceiptRevisions.has('ec4adf43982532003a88654857237c3ff36da82b'), true)
  assert.equal(maintenanceReceiptRevisions.has('514f908fe70f1fa960b8eb9fe627925c9829ecd3'), true)
  assert.equal(maintenanceReceiptRevisions.has('14a13853e40c1d693d4704c0303710d1403f3d47'), true)
  assert.equal(maintenanceReceiptRevisions.has('79795551c3332ebd4073a89df5cde9794d319162'), true)
  assert.equal(maintenanceReceiptRevisions.has('f904b3fcb1013f34296cfcf8ad742f95cbd628d1'), true)
  assert.equal(maintenanceReceiptRevisions.has('0509a2d7a6eef71020314ef07855dc47238c54ec'), true)
  assert.equal(maintenanceReceiptRevisions.has('b6de155eadd354796c6267c39b1bc4bcfab5fdef'), true)
  assert.equal(maintenanceReceiptRevisions.has('918fb534d4d69718e84d96b1b840fc730f547102'), true)
  assert.equal(maintenanceReceiptRevisions.has('19c2ab7ef48f52fd16924c554c5dba993405fb74'), true)
  assert.equal(maintenanceReceiptRevisions.has('74cbbec977dc0f7c9221bcef3e58660b260a6472'), true)
  assert.equal(maintenanceReceiptRevisions.has('9b96334331f9b1e6d62c5014f0d263781eab2729'), true)
  assert.equal(maintenanceReceiptRevisions.has('b3f281f2dd9404730948f01dd44f55640bc8c044'), true)
  assert.equal(maintenanceReceiptRevisions.has('1a8415e56c21b8303feb15fb8147e29dc9d0e947'), true)
  assert.equal(maintenanceReceiptRevisions.has('769ceca6505b7c873378eab4c9fa54a31a8a2765'), true)
  assert.equal(maintenanceReceiptRevisions.has('f668de2c990776e756cce504f478feecb523a5ec'), true)
  assert.equal(maintenanceReceiptRevisions.has('e0b87a520ef74ab04a95a9615f9d19fe69aeb087'), true)
  assert.equal(maintenanceReceiptRevisions.has('3ed04520fc86fab6fc0ccc4f37008536509e05c4'), true)
  assert.equal(maintenanceReceiptRevisions.has('88f0825edc0be9948a0a846df188af860244ab80'), true)
  assert.equal(maintenanceReceiptRevisions.has('99842944cc85ce0cc592f76430acfeade3fa57a1'), true)
  assert.equal(maintenanceReceiptRevisions.has('a3a0d3855beb4c6897f019306bbd54b844d1e107'), true)
  assert.equal(maintenanceReceiptRevisions.has('51e787aecd371e96b7ff8f43d55ee68d9ce26c39'), true)
  assert.equal(maintenanceReceiptRevisions.has('f3d653671bc087e8b80c47136ff102ad714290a8'), true)
  assert.equal(maintenanceReceiptRevisions.has('d23d959d277a841a2a2857ae9f402d136d0d1b01'), true)
  assert.equal(maintenanceReceiptRevisions.has('e02dde6b637557dd0203f3785c91969f1807b3f9'), true)
  assert.equal(maintenanceReceiptRevisions.has('5c9a928d6dac2fe4315db191b32981d0fbd95dac'), true)
  assert.equal(maintenanceReceiptRevisions.has('ac6d4f421ceee1c6b8a84c2b2570b41bfb1cbc6c'), true)
  assert.equal(maintenanceReceiptRevisions.has('2dc55046bb571d7b1a14369f62dc4a21edfcc033'), true)
  assert.equal(maintenanceReceiptRevisions.has('40af73b9625b1b91fa5a1a014d52d0eacd48f4d8'), true)
  assert.equal(maintenanceReceiptRevisions.has('20409adfec88c0fd2055c2788482916e42dff8e6'), true)
  assert.equal(maintenanceReceiptRevisions.has('e2ff02c40412dca1a41480e679ad244b857b9603'), true)
  assert.equal(maintenanceReceiptRevisions.has('7f4c872a31bb1f80c10d5ed04ebb0348054abb6d'), true)
  assert.equal(maintenanceReceiptRevisions.has('9460bc38a7310c02ca52cfdf159b0caa50016013'), true)
  assert.equal(maintenanceReceiptRevisions.has('aa55a61d974c863ef4413446f327dde3e2039c5d'), true)
  assert.equal(maintenanceReceiptRevisions.has('aa0426f51d425d522f84e01cbda2a771e39d6b48'), true)
  assert.equal(maintenanceReceiptRevisions.has('695e2327ed1dfd8b33b83a00ec56c19f0f0d27fa'), true)
  assert.equal(maintenanceReceiptRevisions.has('527d4da3b0b520f002386c052d18a07715500a90'), true)
  assert.equal(maintenanceReceiptRevisions.has('c42d40bfd9cb5f8026e9391ed106a7ab2826d09d'), true)
  assert.equal(maintenanceReceiptRevisions.has('1456dfd1da00ea565bc377d8b20bbfd8030f6853'), true)
  assert.equal(maintenanceReceiptRevisions.has('ffea648575839712cff718c404cc00270b443fbe'), true)
  assert.equal(maintenanceReceiptRevisions.has('e562a2fe646bb77edb78c9f30aeeb9c3d8546b3e'), true)
  assert.equal(maintenanceReceiptRevisions.has('be9d093bb29485c865995fd239011df52ae63755'), true)
  assert.equal(maintenanceReceiptRevisions.has('f081aedb0dde0c3dfbb54368e2f54292f3dbbecb'), true)
  assert.equal(maintenanceReceiptRevisions.has('02ff67ebc34cf06db5e85d23aa8ca3075d3980a6'), true)
  assert.equal(maintenanceReceiptRevisions.has('31e40e12f92bea7659bb357aa0fcb23a9ce8823e'), true)
  assert.equal(maintenanceReceiptRevisions.has('fd93f06b8c60cf0e51f16795c0720a3a165d6d93'), true)
  assert.equal(maintenanceReceiptRevisions.has('8f9742e6aef4e09802bb4b5f663442c0a9a57ca6'), true)
  assert.equal(maintenanceReceiptRevisions.has('8507efb5f4678debcc7f01a2d2f9d9467ccfe794'), true)
  assert.equal(maintenanceReceiptRevisions.has('cb978d9c634917cdbe86b374a1d5dcbd020010a7'), true)
  assert.equal(maintenanceReceiptRevisions.has('0baf18cde750f3c633a5ea065af95b149aae6a18'), true)
  assert.equal(maintenanceReceiptRevisions.has('27169ded2c1494185255e1183b86711f8230c3a2'), true)
  assert.equal(maintenanceReceiptRevisions.has('b8ca570ca83799afb5fee101999911f7e0d520b1'), true)
  assert.equal(maintenanceReceiptRevisions.has('86e0a7882e2efe5ad85b9e1f484763a1dd9b2ff9'), true)
  assert.equal(maintenanceReceiptRevisions.has('9c4ae5cf219c906b4b89cbca723e35ee960062b8'), true)
  assert.equal(maintenanceReceiptRevisions.has('66dcd9f5cdecdf1e4d96c6c7710b961057d10fa6'), true)
  assert.equal(maintenanceReceiptRevisions.has('95750df7df4b0cd0f789badfa420ffae7c82447c'), true)
  assert.equal(maintenanceReceiptRevisions.has('287e695b850b271aca3c658f2f7168bb9ee21028'), true)
  assert.equal(maintenanceReceiptRevisions.has('a8bef17ddb4697e1fb1fe06d472ac91eecef3fe8'), true)
  assert.equal(maintenanceReceiptRevisions.has('cf42fd21fb87c71c6317be97acf9e0906d6096ae'), true)
  assert.equal(maintenanceReceiptRevisions.has('7095135a87d28fc0e3889d6c5a654fae09c4ec19'), true)
  assert.equal(maintenanceReceiptRevisions.has('4ab6e1187867b64d96106850f18df16086291186'), true)
  assert.equal(maintenanceReceiptRevisions.has('2e2b7eda7d35feabad6ed4352fffc7ed90130e13'), true)
  assert.equal(maintenanceReceiptRevisions.has('91d2011eb3cb448a51a296385cee3857d62ae4c5'), true)
  assert.equal(maintenanceReceiptRevisions.has('f19903a02301c44068ac9a55fd3e9d6961d55b26'), true)
  assert.equal(maintenanceReceiptRevisions.has('29b20dbf700308918e126ced7c4ea1ee9030964a'), true)
  assert.equal(maintenanceReceiptRevisions.has('7231b0cabf01a645ace4583c5ff2c2873c1e7e40'), true)
  assert.equal(maintenanceReceiptRevisions.has('82a632c43e44c8a8285d68dea9b6b1c818343115'), true)
  assert.equal(maintenanceReceiptRevisions.has('41b2f2e0b1ccabd2ee1a45fa37364dd854ea297f'), true)
  assert.equal(maintenanceReceiptRevisions.has('29c8b62e2eee761f66ceecc8692e35423fa8508d'), true)
  assert.equal(maintenanceReceiptRevisions.has('3a986cfdacac0db1c4f2c69b1d7b407086e8bffa'), true)
  assert.equal(maintenanceReceiptRevisions.has('30d6e03adde31c2882046e8d49f31e838c0c104a'), true)
  assert.equal(maintenanceReceiptRevisions.has('adcf324c7196d18e5675752bfcfc30ea196105d0'), true)
})

test('settled storage requires the receipt before and after byte observation', async () => {
  const pending = { ...ready, backendPending: true }
  const statuses = [pending, ready, pending, ready, ready]
  const events = []
  const observation = await observeManabitanStorage({ ...params,
    readStatus: () => { events.push('status'); return statuses.shift() },
    settleBytes: () => { events.push('bytes'); return { value: { originStorageBytes: 30 } } },
  })
  assert.deepEqual(events, ['status', 'status', 'bytes', 'status', 'status', 'bytes', 'status'])
  assert.deepEqual(observation.receipt, ready)
  assert.equal(observation.value.originStorageBytes, 30)
})

test('storage rejects a replaced generation, a failed maintenance job and a stalled RPC', async () => {
  for (const [status, message] of [
    [{ ...ready, generationId: 'replacement' }, /generation changed/],
    [{ ...ready, phase: 'failed' }, /maintenance failed/],
    [{ ...ready, lookupWarmError: 'failed' }, /maintenance failed/],
    [new Promise(() => {}), /timed out/],
  ]) {
    await assert.rejects(observeManabitanStorage({ ...params, timeoutMs: 25,
      readStatus: () => status, settleBytes: () => assert.fail('Read bytes without a receipt'),
    }), message)
  }
})

test('a timed-out observation preserves the last optimizer phase for diagnosis', async () => {
  await assert.rejects(observeManabitanStorage({ ...params, timeoutMs: 25,
    readStatus: () => ({ ...ready, phase: 'recompress', workerPending: true }),
    settleBytes: () => assert.fail('Read bytes before recompression finished'),
  }), /timed out .*phase=recompress.*workerPending=true/)
})

test('new durable checkpoints allow slow work to finish before both storage checks', async () => {
  let elapsed = 0
  let byteReads = 0
  const steps = [
    { ...ready, phase: 'discover', workerPending: true, checkpointVersion: 694 },
    { ...ready, phase: 'discover', workerPending: true, checkpointVersion: 697 },
    { ...ready, checkpointVersion: 929 },
    { ...ready, checkpointVersion: 929 },
  ]
  const result = await observeManabitanStorage({ ...params, timeoutMs: 100, pollMs: 0, now: () => elapsed,
    readStatus() { elapsed += 42; return steps.shift() },
    settleBytes() { ++byteReads; return { value: 123 } },
  })
  assert.equal(result.receipt.checkpointVersion, 929)
  assert.equal(result.value, 123)
  assert.equal(byteReads, 1)
  assert.equal(steps.length, 0)
})

test('unqualified observations cannot renew the original timeout', async () => {
  const discovering = { ...ready, phase: 'discover', workerPending: true }
  for (const observation of [
    {}, {checkpointVersion: 4}, {checkpointVersion: 2}, {checkpointVersion: -1}, {checkpointVersion: 5.1},
    {checkpointVersion: 99, dictionaryTitle: 'Different'}, {checkpointVersion: 99, strategyVersion: 'old'},
    {checkpointVersion: 99, phase: 'deferred'}, {checkpointVersion: 99, phase: null},
  ]) {
    let elapsed = 0
    let reads = 0
    await assert.rejects(observeManabitanStorage({ ...params, timeoutMs: 100, pollMs: 0, now: () => elapsed,
      readStatus() {
        elapsed += 35
        return { ...discovering, ...(++reads === 1 ? {checkpointVersion: 4} : observation) }
      },
      settleBytes: () => assert.fail('Unfinished job was accepted'),
    }), /timed out .*highestCheckpoint=4/)
    assert.equal(reads, 3)
  }
})

test('steady progress is bounded by the absolute observation limit', async () => {
  let elapsed = 0
  await assert.rejects(observeManabitanStorage({ ...params, timeoutMs: 100, pollMs: 0, now: () => elapsed,
    readStatus() { elapsed += 40; return { ...ready, phase: 'recompress', workerPending: true, checkpointVersion: elapsed } },
    settleBytes: () => assert.fail('Unfinished job was accepted'),
  }), /timed out .*highestCheckpoint=280/)
  assert.equal(elapsed, 320)
})
