// SPDX-License-Identifier: GPL-3.0-or-later

// Add a production source revision only after its passive observer has been reviewed.
export const maintenanceReceiptRevisions = new Set([
  'cbad99f4c8c46ec3a6e324b2311e9d398da929ae',
  '5cc93d53921ba8ffb6a5dd0a2d1b95285d97d29b',
  '80cb3f13bdebea8db1b47a00b89665c4cbf6020a',
  'd5d0f655600a0fcf9156814d53e2f4d9e1375be0',
  'e50297c5bbdb2e24f994f9140587cfea0ca8372a',
  '2de4e473ac71afb978c5c88010d84db61a1ad127',
  '06c0f6bc1abecd8d627ea0be8c727fc0ba29635b',
  'bc79e8443015c7679eb48f528023edf1b555018e',
  'f9d01f9ddb4672ffec3ea594b157f14358e755f9',
  '94d4f1fd82306ecaea7e833884c8f9224796f166',
  '8b18a3067bfbe03e75ad916b5af24825f82b3fdb',
  '226999136c4db231f4c22a77035abc16c27bc267',
  '6a2a6acbee4b6bc76b93c7cbdfed04eae20baa50',
  '75c3579f73ef5ebeaafb3e43f52969f45f263c85',
  '19765954b12c851e393a0b710c19efabdd0b2acf',
  'dc48dc538551bdf06ce6541bf8cf8f69aea6ad2a',
  'c0c9bd8d3aac9cca6e4cb75e163a686e0090b363',
  '0b6ac793d4f068329e9e32722e16c5aa920f5b38',
  'd4c46a99af0c120b245f84d3bcb19ecc63d0273b',
  'ee0692463d5b2133baa33b4e110fde4c07eba6f0',
  '2f262db5317cd9a7d65c1bd4b3acd4799c36f684',
  'e5a63bf3934e9d54b2db2b6c7e13a6b53198692e',
  '4aecc94def08d37b67031fdd30cacbf714893a89',
  'bcee2c4b03080634b3c7401e2868ee4b18a8aae9',
  'fd72ae0cfc211b38d7e4253f2417d9a66e146641',
  'dafc020e9a50cacc47c0e0937ae14cddd740fba2',
  'fe0455bfecc9bdaeece68a8748d72f4fbe57099c',
  '6b308664e8690bcff04d4b8f8724810eb818c008',
  'a73f66d9935c390d21d467addcf87318d5d13f13',
  'ca516950ed6918d1f158f8ff5001120e9046f331',
  '5a3107a04819c2e7b98c343c60f8667b00525507',
  '1e4c397c40add3310f1eec8a4bb208e0fa43ed7f',
  '82ae821a1f262a7df9cb8a225ef7330cdeecb32f',
  '11d7bdc2c264e5579d2aa44694a3b8a5027b5e7b',
  '0e62e55244dde5b5fb7a613832ce1e8e3dfd4bb6',
  'a300cd78e99f897fe36f15306ea85f079f4bd123',
  'a5c27f858f552539a8f6a5c49ffb4b271303c7ae',
  '9cacc59f8e6604596536cddfdbaccdbc7095648b',
  '0a9e3d418b2aa9b30ec2101162824f5e7b9b8f7b',
  'b16cadff1432029b6f77597435d3b6ed940bbf82',
  '880aad352364897da5331c1f96b51ce5eb458763',
  'e7a1f359768f8a9480ae529cb6b4d78b902946cc',
  '8beea4b175361edd0d7e1114d3f112c59ce5ba3a',
  'da24eff0e1be276b2a033b60f2f9838c9353c712',
  'ec4adf43982532003a88654857237c3ff36da82b',
  '514f908fe70f1fa960b8eb9fe627925c9829ecd3',
  '14a13853e40c1d693d4704c0303710d1403f3d47',
  '79795551c3332ebd4073a89df5cde9794d319162',
  'f904b3fcb1013f34296cfcf8ad742f95cbd628d1',
  '0509a2d7a6eef71020314ef07855dc47238c54ec',
  'b6de155eadd354796c6267c39b1bc4bcfab5fdef',
  '918fb534d4d69718e84d96b1b840fc730f547102',
  '19c2ab7ef48f52fd16924c554c5dba993405fb74',
  '74cbbec977dc0f7c9221bcef3e58660b260a6472',
  '9b96334331f9b1e6d62c5014f0d263781eab2729',
  'b3f281f2dd9404730948f01dd44f55640bc8c044',
  '1a8415e56c21b8303feb15fb8147e29dc9d0e947',
  '769ceca6505b7c873378eab4c9fa54a31a8a2765',
  'f668de2c990776e756cce504f478feecb523a5ec',
  'e0b87a520ef74ab04a95a9615f9d19fe69aeb087',
  '3ed04520fc86fab6fc0ccc4f37008536509e05c4',
  '88f0825edc0be9948a0a846df188af860244ab80',
  '99842944cc85ce0cc592f76430acfeade3fa57a1',
  'a3a0d3855beb4c6897f019306bbd54b844d1e107',
  '51e787aecd371e96b7ff8f43d55ee68d9ce26c39',
  '527d4da3b0b520f002386c052d18a07715500a90',
  '1456dfd1da00ea565bc377d8b20bbfd8030f6853',
  'ffea648575839712cff718c404cc00270b443fbe',
  'e562a2fe646bb77edb78c9f30aeeb9c3d8546b3e',
  'be9d093bb29485c865995fd239011df52ae63755',
  'f081aedb0dde0c3dfbb54368e2f54292f3dbbecb',
  '02ff67ebc34cf06db5e85d23aa8ca3075d3980a6',
  '31e40e12f92bea7659bb357aa0fcb23a9ce8823e',
  'fd93f06b8c60cf0e51f16795c0720a3a165d6d93',
  '8f9742e6aef4e09802bb4b5f663442c0a9a57ca6',
])

export function matchesManabitanMaintenanceJob(receipt, dictionaryTitle, generationId) {
  return typeof generationId === 'string' && generationId.length > 0 && generationId.length <= 256
    && receipt?.dictionaryTitle === dictionaryTitle && receipt.generationId === generationId
    && receipt.strategyVersion === 'fastcover-f18-level3-16k-w64k-v3-raw-entry'
}

export function isSettledManabitanReceipt(receipt, dictionaryTitle, generationId) {
  return matchesManabitanMaintenanceJob(receipt, dictionaryTitle, generationId)
    && (receipt.phase === 'completed' || receipt.phase === 'no-gain')
    && receipt.indexReady === true && receipt.backendPending === false
    && receipt.workerPending === false && receipt.lookupWarmError === null
}
