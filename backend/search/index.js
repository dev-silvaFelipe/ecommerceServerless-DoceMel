const { BedrockRuntimeClient, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand } = require('@aws-sdk/lib-dynamodb');
const { createSearchHandler } = require('./search-service');

const region = process.env.AWS_REGION || 'us-east-1';
const bedrock = new BedrockRuntimeClient({ region });
const s3 = new S3Client({ region });
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));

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

async function loadProducts() {
  const products = [];
  let startKey;
  do {
    const response = await dynamo.send(new ScanCommand({
      TableName: process.env.PRODUCTS_TABLE,
      ExclusiveStartKey: startKey,
    }));
    products.push(...(response.Items || []));
    startKey = response.LastEvaluatedKey;
  } while (startKey);
  return products;
}

const handler = createSearchHandler({
  embedQuery,
  loadIndex,
  loadProducts,
  limit: 10,
});

module.exports = { ...require('./search-service'), handler, embedQuery, loadIndex, loadProducts };
