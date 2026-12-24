const fs = require('node:fs');
const path = require('node:path');

const { BedrockRuntimeClient, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');

const MODEL_ID = 'amazon.titan-embed-text-v2:0';
const REGION = 'us-east-1';
const CATALOG_PATH = path.resolve(__dirname, '../../e-commerce-Sorveteria/products.json');
const FAQ_PATH = path.resolve(__dirname, '../../docs/faq-loja.md');

function parseArgs(argv) {
  const args = { dryRun: false, bucket: undefined, key: 'semantic-index/catalog-vectors.json', output: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--bucket') args.bucket = argv[++i];
    else if (argv[i] === '--key') args.key = argv[++i];
    else if (argv[i] === '--output') args.output = argv[++i];
    else throw new Error(`Argumento desconhecido: ${argv[i]}`);
  }
  return args;
}

function extractEmbedding(body) {
  const parsed = typeof body === 'string' ? JSON.parse(body) : body;
  return parsed && Array.isArray(parsed.embedding) ? parsed.embedding : undefined;
}

async function embedText(client, text) {
  const response = await client.send(new InvokeModelCommand({
    modelId: MODEL_ID,
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify({ inputText: text }),
  }));
  const body = JSON.parse(new TextDecoder().decode(response.body));
  const embedding = extractEmbedding(body);
  if (!Array.isArray(embedding) || embedding.length === 0) {
    throw new Error('O modelo não retornou um embedding válido.');
  }
  return embedding;
}

function productText(product) {
  return [
    product.nome,
    product.categoria,
    product.descricaoEnriquecida || product.descricao,
    `Disponibilidade: ${product.disponivel ? 'disponível no catálogo' : 'indisponível no catálogo'}`,
    `Ingredientes conhecidos: ${(product.ingredientesConhecidos || []).join(', ') || 'não informados'}`,
    (product.palavrasChave || []).join(', '),
    (product.ocasioes || []).join(', '),
  ].filter(Boolean).join('\n');
}

function faqChunks(markdown) {
  const title = (markdown.match(/^#\s+.+$/m) || [''])[0];
  const sections = markdown.split(/^##\s+/m).slice(1);
  return sections.map((section, index) => {
    const newline = section.indexOf('\n');
    const heading = newline === -1 ? section.trim() : section.slice(0, newline).trim();
    const body = newline === -1 ? '' : section.slice(newline + 1).trim();
    return {
      id: `faq:${index + 1}`,
      type: 'faq',
      title: heading,
      text: [title, `## ${heading}`, body].filter(Boolean).join('\n'),
    };
  }).filter((chunk) => chunk.text.trim().length > title.length);
}

async function buildIndex(bedrockClient) {
  const products = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const faq = fs.readFileSync(FAQ_PATH, 'utf8');
  const entries = [];

  for (const product of products) {
    entries.push({
      id: `product:${product.id}`,
      type: 'product',
      productId: product.id,
      text: productText(product),
      embedding: await embedText(bedrockClient, productText(product)),
    });
  }

  for (const chunk of faqChunks(faq)) {
    entries.push({
      ...chunk,
      embedding: await embedText(bedrockClient, chunk.text),
    });
  }

  return {
    modelId: MODEL_ID,
    region: REGION,
    generatedAt: new Date().toISOString(),
    entries,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dryRun && !args.bucket && !process.env.VECTOR_INDEX_BUCKET) {
    throw new Error('Use --dry-run ou informe --bucket (ou VECTOR_INDEX_BUCKET).');
  }

  const bedrock = new BedrockRuntimeClient({ region: REGION });
  const index = await buildIndex(bedrock);

  if (args.output) {
    const outputPath = path.resolve(args.output);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `${JSON.stringify(index, null, 2)}\n`);
    console.log(`Índice local salvo em ${outputPath}`);
  }

  if (args.dryRun) {
    console.log(JSON.stringify({
      ...index,
      entries: index.entries.map((entry) => ({ ...entry, embedding: `[${entry.embedding.length} values]` })),
    }, null, 2));
    return;
  }

  const bucket = args.bucket || process.env.VECTOR_INDEX_BUCKET;
  const s3 = new S3Client({ region: REGION });
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: args.key,
    Body: JSON.stringify(index),
    ContentType: 'application/json',
  }));
  console.log(`Índice salvo em s3://${bucket}/${args.key}`);
}

module.exports = { parseArgs, extractEmbedding, embedText, productText, faqChunks, buildIndex };

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
