const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GUARDRAIL,
  retrieveContext,
  createAssistantHandler,
} = require('../assistant/assistant-service');

test('guardrail RAG contém limites estritos', () => {
  assert.match(GUARDRAIL, /Responda apenas com base no contexto/);
  assert.match(GUARDRAIL, /Nunca invente ingredientes, preços, horários ou disponibilidade/);
});

test('payload inválido ou vazio retorna 400', async () => {
  const handler = createAssistantHandler({
    embedQuery: async () => [],
    loadIndex: async () => ({ entries: [] }),
    generateAnswer: async () => '',
  });
  assert.equal((await handler({ body: '{}' })).statusCode, 400);
  assert.equal((await handler({ body: '{' })).statusCode, 400);
});

test('recuperação ranqueia chunks por similaridade', () => {
  const index = {
    entries: [
      { id: 'a', text: 'A', embedding: [1, 0] },
      { id: 'b', text: 'B', embedding: [0, 1] },
    ],
  };
  const context = retrieveContext([1, 0], index);
  assert.equal(context[0].id, 'a');
});

test('falha externa retorna fallback amigável', async () => {
  const handler = createAssistantHandler({
    embedQuery: async () => { throw new Error('Bedrock falhou'); },
    loadIndex: async () => ({ entries: [] }),
    generateAnswer: async () => '',
  });
  const response = await handler({ body: JSON.stringify({ message: 'Qual horário?' }) });
  assert.equal(response.statusCode, 200);
  assert.match(JSON.parse(response.body).answer, /não consegui consultar|fale diretamente/i);
});
