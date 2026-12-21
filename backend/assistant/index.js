const { BedrockRuntimeClient, InvokeModelCommand, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { createAssistantHandler } = require('./assistant-service');

const region = process.env.AWS_REGION || 'us-east-1';
const bedrock = new BedrockRuntimeClient({ region });
const s3 = new S3Client({ region });

async function readBody(body) {
  if (typeof body?.transformToString === 'function') return body.transformToString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return String(body);
}

async function embedQuery(text) {
  const response = await bedrock.send(new InvokeModelCommand({
    modelId: 'amazon.titan-embed-text-v2:0',
    contentType: 'application/json',
    accept: 'application/json',
    body: JSON.stringify({ inputText: text }),
  }));
  const body = JSON.parse(await readBody(response.body));
  if (!Array.isArray(body.embedding) || body.embedding.length === 0) {
    throw new Error('Embedding da consulta inválido.');
  }
  return body.embedding;
}

async function loadIndex() {
  const response = await s3.send(new GetObjectCommand({
    Bucket: process.env.VECTOR_INDEX_BUCKET,
    Key: process.env.VECTOR_INDEX_KEY || 'semantic-index/catalog-vectors.json',
  }));
  return JSON.parse(await readBody(response.Body));
}

async function generateAnswer(systemPrompt, userPrompt) {
  const response = await bedrock.send(new ConverseCommand({
    modelId: 'amazon.nova-lite-v1:0',
    system: [{ text: systemPrompt }],
    messages: [{ role: 'user', content: [{ text: userPrompt }] }],
    inferenceConfig: { maxTokens: 500, temperature: 0.2 },
  }));
  const answer = response.output?.message?.content?.map((item) => item.text || '').join('').trim();
  if (!answer) throw new Error('Resposta vazia do modelo.');
  return answer;
}

const handler = createAssistantHandler({ embedQuery, loadIndex, generateAnswer });

module.exports = { handler, embedQuery, loadIndex, generateAnswer };
