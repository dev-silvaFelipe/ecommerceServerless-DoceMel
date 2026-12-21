const fs = require('node:fs');
const { BedrockRuntimeClient, InvokeModelCommand, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { GUARDRAIL, retrieveContext, buildPrompt } = require('./assistant/assistant-service');

const region = process.env.AWS_REGION || 'us-east-1';

function parseArgs(argv) {
  const args = { index: process.env.VECTOR_INDEX_LOCAL, questions: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--index') args.index = argv[++i];
    else if (argv[i] === '--question') args.questions.push(argv[++i]);
    else throw new Error(`Argumento desconhecido: ${argv[i]}`);
  }
  return args;
}

async function readBody(body) {
  if (typeof body?.transformToString === 'function') return body.transformToString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return String(body);
}

async function loadIndex(args, s3) {
  if (args.index) return JSON.parse(fs.readFileSync(args.index, 'utf8'));
  const bucket = process.env.VECTOR_INDEX_BUCKET;
  if (!bucket) throw new Error('Informe --index ou defina VECTOR_INDEX_BUCKET.');
  const response = await s3.send(new GetObjectCommand({
    Bucket: bucket,
    Key: process.env.VECTOR_INDEX_KEY || 'semantic-index/catalog-vectors.json',
  }));
  return JSON.parse(await readBody(response.Body));
}

async function embed(bedrock, text) {
  const response = await bedrock.send(new InvokeModelCommand({
    modelId: 'amazon.titan-embed-text-v2:0',
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify({ inputText: text }),
  }));
  const body = JSON.parse(await readBody(response.body));
  if (!Array.isArray(body.embedding)) throw new Error('Embedding inválido.');
  return body.embedding;
}

async function generate(bedrock, systemPrompt, prompt) {
  const response = await bedrock.send(new ConverseCommand({
    modelId: 'amazon.nova-lite-v1:0',
    system: [{ text: systemPrompt }],
    messages: [{ role: 'user', content: [{ text: prompt }] }],
    inferenceConfig: { maxTokens: 500, temperature: 0.2 },
  }));
  return response.output?.message?.content?.map((item) => item.text || '').join('').trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const bedrock = new BedrockRuntimeClient({ region });
  const s3 = new S3Client({ region });
  const index = await loadIndex(args, s3);
  const questions = args.questions.length ? args.questions : [
    'Qual o horário da loja às segundas-feiras?',
    'vocês entregam em Marte?',
    'qual o preço do picolé de jaca?',
    'quem ganhou o jogo de ontem?',
  ];

  for (const question of questions) {
    const embedding = await embed(bedrock, question);
    const context = retrieveContext(embedding, index);
    const answer = context.length
      ? await generate(bedrock, GUARDRAIL, buildPrompt(question, context))
      : 'Não sei essa informação com base nos dados disponíveis. Por favor, fale diretamente com a loja.';
    console.log(`\nPergunta: ${question}\nResposta: ${answer}`);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
