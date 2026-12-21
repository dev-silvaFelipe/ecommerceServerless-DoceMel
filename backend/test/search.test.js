const test = require('node:test');
const assert = require('node:assert/strict');
const { cosineSimilarity, createSearchHandler } = require('../search/search-service');

test('consulta vazia retorna 400', async () => {
  const handler = createSearchHandler({
    embedQuery: async () => [],
    loadIndex: async () => ({ entries: [] }),
    loadProducts: async () => [],
  });
  const response = await handler({ queryStringParameters: { query: '   ' } });
  assert.equal(response.statusCode, 400);
});

test('calcula similaridade de cosseno', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-10);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-10);
  assert.ok(cosineSimilarity([1, 0], [1, 1]) > 0.7);
  assert.equal(cosineSimilarity([1], [1, 2]), -1);
});

test('erro externo usa fallback vazio', async () => {
  const handler = createSearchHandler({
    embedQuery: async () => { throw new Error('Bedrock indisponível'); },
    loadIndex: async () => ({ entries: [] }),
    loadProducts: async () => [],
  });
  const response = await handler({ queryStringParameters: { query: 'sorvete' } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), []);
});
