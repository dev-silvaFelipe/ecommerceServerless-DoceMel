const test = require('node:test');
const assert = require('node:assert/strict');
const { createConfigSource, parseArgs } = require('../../scripts/sync-auth-config');

test('Gera configuração pública apenas com os identificadores Cognito necessários', () => {
  const source = createConfigSource({
    userPoolId: 'us-east-1_example',
    userPoolClientId: 'public-client-id',
    region: 'us-east-1',
  });

  assert.match(source, /"userPoolId": "us-east-1_example"/);
  assert.match(source, /"userPoolClientId": "public-client-id"/);
  assert.doesNotMatch(source, /secret|password|token/i);
});

test('Configuração exige --write explícito e aceita selecionar stack/região/perfil', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.write, false);

  const options = parseArgs([
    '--stack',
    'StoreStack',
    '--region',
    'us-west-2',
    '--profile',
    'dev',
    '--write',
  ]);
  assert.deepEqual(options, {
    write: true,
    stackName: 'StoreStack',
    region: 'us-west-2',
    profile: 'dev',
  });

  assert.throws(() => parseArgs(['--stack']), /Uso:/);
});
