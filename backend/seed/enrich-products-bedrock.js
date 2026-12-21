const fs = require('node:fs');
const path = require('node:path');

const { BedrockRuntimeClient, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand } = require('@aws-sdk/lib-dynamodb');

const MODEL_ID = 'amazon.nova-lite-v1:0';
const DEFAULT_REGION = 'us-east-1';
const CATALOG_PATH = path.resolve(
  __dirname,
  '../../e-commerce-Sorveteria/products.json'
);

function parseArgs(argv) {
  const args = {
    limit: undefined,
    dryRun: false,
    database: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--database') {
      args.database = true;
    } else if (arg === '--limit') {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('O valor de --limit deve ser um inteiro positivo.');
      }
      args.limit = value;
      i += 1;
    } else if (arg.startsWith('--limit=')) {
      const value = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('O valor de --limit deve ser um inteiro positivo.');
      }
      args.limit = value;
    } else {
      throw new Error(`Argumento desconhecido: ${arg}`);
    }
  }

  return args;
}

function extractJson(text) {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1] : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');

  if (start === -1 || end === -1 || end < start) {
    throw new Error('O modelo não retornou um objeto JSON.');
  }

  return JSON.parse(candidate.slice(start, end + 1));
}

function validateEnrichment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('A saída deve ser um objeto JSON.');
  }

  const allowedFields = ['descricaoEnriquecida', 'palavrasChave', 'ocasioes'];
  if (!allowedFields.every((field) => Object.prototype.hasOwnProperty.call(value, field)) ||
      Object.keys(value).some((field) => !allowedFields.includes(field))) {
    throw new Error('A saída JSON deve conter somente os campos esperados.');
  }

  if (
    typeof value.descricaoEnriquecida !== 'string' ||
    value.descricaoEnriquecida.trim().length === 0 ||
    !Array.isArray(value.palavrasChave) ||
    !value.palavrasChave.every((item) => typeof item === 'string') ||
    !Array.isArray(value.ocasioes) ||
    !value.ocasioes.every((item) => typeof item === 'string')
  ) {
    throw new Error('A saída JSON não possui os campos esperados e os tipos corretos.');
  }

  return {
    descricaoEnriquecida: value.descricaoEnriquecida.trim(),
    palavrasChave: [...new Set(value.palavrasChave.map((item) => item.trim().toLocaleLowerCase('pt-BR')).filter(Boolean))],
    ocasioes: [...new Set(value.ocasioes.map((item) => item.trim().toLocaleLowerCase('pt-BR')).filter(Boolean))],
  };
}

function buildPrompt(product) {
  const ingredients = product.ingredientesConhecidos ?? product.ingredientes ?? [];

  return [
    'Você é um assistente de enriquecimento de catálogo.',
    'Use SOMENTE os dados fornecidos abaixo.',
    'É proibido inventar ingredientes, alergênicos, composição, características nutricionais ou informações não listadas.',
    'Não confirme ingredientes quando o campo estiver vazio ou marcado para revisão.',
    'Não use frases que apresentem os dados como confirmados pela loja quando estiverem marcados como revisar.',
    'Use descrições secas e literais. Não use clichês promocionais, marketing exagerado ou a expressão "ingredientes selecionados".',
    'Escreva palavrasChave e ocasioes em letras minúsculas.',
    'Para palavrasChave, use termos curtos e relevantes ao nome, categoria e dados fornecidos.',
    'Retorne somente JSON válido, sem markdown ou texto adicional.',
    'O JSON deve conter exatamente: descricaoEnriquecida (string), palavrasChave (array de strings) e ocasioes (array de strings).',
    'Dados do produto:',
    JSON.stringify({
      nome: product.nome,
      categoria: product.categoria,
      preco: product.preco,
      descricao: product.descricao,
      ingredientesConhecidos: ingredients,
      ingredientesStatus: product.ingredientesStatus,
    }),
  ].join('\n');
}

async function invokeNova(client, product) {
  const response = await client.send(new ConverseCommand({
    modelId: MODEL_ID,
    messages: [{
      role: 'user',
      content: [{ text: buildPrompt(product) }],
    }],
    inferenceConfig: {
      maxTokens: 700,
      temperature: 0.2,
    },
  }));

  const text = response.output?.message?.content
    ?.map((content) => content.text || '')
    .join('\n')
    .trim();

  if (!text) {
    throw new Error(`O modelo não retornou texto para o produto ${product.id}.`);
  }

  return validateEnrichment(extractJson(text));
}

async function saveToDatabase(products) {
  const tableName = process.env.PRODUCTS_TABLE;
  if (!tableName) {
    throw new Error('Defina PRODUCTS_TABLE para usar --database.');
  }

  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || DEFAULT_REGION }));
  for (const product of products) {
    await client.send(new PutCommand({
      TableName: tableName,
      Item: product,
    }));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const region = process.env.AWS_REGION || DEFAULT_REGION;
  const products = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));

  if (!Array.isArray(products)) {
    throw new Error('O catálogo deve ser uma lista de produtos.');
  }

  const selected = args.limit ? products.slice(0, args.limit) : products;
  const bedrock = new BedrockRuntimeClient({ region });
  const enriched = [];

  for (const product of selected) {
    const fields = await invokeNova(bedrock, product);
    const result = {
      ...product,
      ...fields,
    };
    enriched.push(result);
  }

  const remaining = products.slice(selected.length);
  const updatedCatalog = [...enriched, ...remaining];

  if (args.dryRun) {
    console.log(JSON.stringify(updatedCatalog.slice(0, selected.length), null, 2));
    console.log(`\nDry-run concluído. Nenhum arquivo ou banco foi alterado (${selected.length} produtos).`);
    return;
  }

  if (args.database) {
    await saveToDatabase(updatedCatalog.slice(0, selected.length));
    console.log(`Catálogo atualizado no DynamoDB (${selected.length} produtos).`);
  } else {
    fs.writeFileSync(CATALOG_PATH, `${JSON.stringify(updatedCatalog, null, 2)}\n`);
    console.log(`Catálogo atualizado em ${CATALOG_PATH} (${selected.length} produtos).`);
  }
}

module.exports = {
  extractJson,
  validateEnrichment,
  parseArgs,
  buildPrompt,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
