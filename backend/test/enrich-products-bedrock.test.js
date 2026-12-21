const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseArgs,
  extractJson,
  validateEnrichment,
  buildPrompt,
} = require('../seed/enrich-products-bedrock');

test('parseArgs suporta limit e dry-run', () => {
  assert.deepEqual(parseArgs(['--limit', '3', '--dry-run']), {
    limit: 3,
    dryRun: true,
    database: false,
  });
});

test('extractJson aceita JSON retornado em bloco markdown', () => {
  const parsed = extractJson('```json\n{"descricaoEnriquecida":"Texto","palavrasChave":["sorvete"],"ocasioes":["sobremesa"]}\n```');
  assert.equal(parsed.descricaoEnriquecida, 'Texto');
});

test('validateEnrichment normaliza arrays e rejeita campos inválidos', () => {
  const result = validateEnrichment({
    descricaoEnriquecida: ' Uma descrição ',
    palavrasChave: [' Sorvete ', 'sorvete', ''],
    ocasioes: [' sobremesa ', ''],
  });
  assert.deepEqual(result, {
    descricaoEnriquecida: 'Uma descrição',
    palavrasChave: ['sorvete'],
    ocasioes: ['sobremesa'],
  });
  assert.throws(
    () => validateEnrichment({ descricaoEnriquecida: '', palavrasChave: [], ocasioes: [] }),
    /campos esperados/
  );
  assert.throws(
    () => validateEnrichment({
      descricaoEnriquecida: 'Texto',
      palavrasChave: [],
      ocasioes: [],
      ingredientes: ['inventado'],
    }),
    /somente os campos esperados/
  );
});

test('buildPrompt inclui restrições contra informações inventadas', () => {
  const prompt = buildPrompt({
    nome: 'Sorvete',
    categoria: 'Sorvete',
    preco: 8.5,
    descricao: 'Sorvete cremoso.',
    ingredientesConhecidos: ['leite'],
    ingredientesStatus: 'revisar',
  });
  assert.match(prompt, /É proibido inventar ingredientes/);
  assert.match(prompt, /SOMENTE os dados fornecidos/);
  assert.match(prompt, /descrições secas e literais/);
  assert.match(prompt, /ingredientes selecionados/);
});
