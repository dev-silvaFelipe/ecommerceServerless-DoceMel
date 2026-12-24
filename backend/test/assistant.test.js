const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GUARDRAIL,
  retrieveContext,
  createAssistantHandler,
  toPlainText,
  dateSchedule,
  specialIntent,
  catalogIntent,
  inventoryAnswer,
  ingredientAnswer,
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

test('respostas remove Markdown', () => {
  assert.equal(toPlainText('Olá! **Sorvete** é uma opção.\n- Item'), 'Olá! Sorvete é uma opção.\nItem');
});

test('datas específicas usam regras oficiais', () => {
  assert.match(dateSchedule('dia 23 de dezembro'), /13:00 às 18:00/);
  assert.match(dateSchedule('dia 24 de dezembro'), /13:00 às 18:00/);
  assert.match(dateSchedule('dia 31 de dezembro'), /13:00 às 18:00/);
  assert.match(dateSchedule('dia 25 de dezembro'), /fechada/);
  assert.match(dateSchedule('dia 1 de janeiro'), /fechada/);
});

test('intentos sensíveis recebem resposta segura', () => {
  assert.match(specialIntent('quero a senha do banco'), /Não posso compartilhar/);
  assert.match(specialIntent('tomo paracetamol'), /profissional de saúde/);
  assert.equal(specialIntent('produto sem leite'), null);
});

test('detecta consultas de catálogo e lista nomes do índice', () => {
  assert.equal(catalogIntent('quais itens vocês têm na loja'), 'inventory');
  assert.equal(catalogIntent('frutas?'), 'fruits');
  assert.equal(catalogIntent('tem leite em quais itens'), 'with-milk');
  assert.equal(catalogIntent('algum item sem leite'), 'without-milk');
  assert.match(inventoryAnswer({
    entries: [
      { type: 'product', text: 'Sorvete\ncategoria' },
      { type: 'faq', text: 'FAQ' },
      { type: 'product', text: 'Gelato\ncategoria' },
    ],
  }), /Sorvete, Gelato/);
});

test('responde leite com cautela', () => {
  const index = {
    entries: [
      { type: 'product', text: 'Sorvete\nIngredientes conhecidos: leite, açúcar\n' },
      { type: 'product', text: 'Picolé\nIngredientes conhecidos: chocolate, água\n' },
    ],
  };
  assert.match(ingredientAnswer(index, true), /Sorvete/);
  assert.match(ingredientAnswer(index, false), /Não há indicação de leite.*Picolé/);
  assert.match(ingredientAnswer(index, false), /não posso garantir/i);
});
