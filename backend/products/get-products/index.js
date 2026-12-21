const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');

const {
    DynamoDBDocumentClient,
    ScanCommand
} = require('@aws-sdk/lib-dynamodb');

// Criando o cliente do DynamoDB
const client = new DynamoDBClient({});

const dynamo = DynamoDBDocumentClient.from(client);
const PRODUCTS_CACHE_TTL_MS = 5 * 60 * 1000;
let productsCache;

function isCacheFresh(cacheEntry, nowMs) {
    return Boolean(cacheEntry && cacheEntry.expiresAt > nowMs);
}

// Handler principal da Lambda
exports.handler = async (event) => {

    try {

        console.log('Consultando catálogo de produtos...');

        const nowMs = Date.now();
        if (isCacheFresh(productsCache, nowMs)) {
            console.log(`Catálogo atendido pelo cache em memória (${productsCache.items.length} produtos).`);
            return {
                statusCode: 200,
                headers: {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'private, max-age=300'
                },
                body: JSON.stringify(productsCache.items)
            };
        }

        // Recupera todos os produtos da tabela
        const products = [];

        let lastEvaluatedKey;

        do {

            const response = await dynamo.send(
                new ScanCommand({
                    TableName: process.env.PRODUCTS_TABLE,
                    ExclusiveStartKey: lastEvaluatedKey
                })
            );

            products.push(...(response.Items ?? []));

            lastEvaluatedKey = response.LastEvaluatedKey;

        } while (lastEvaluatedKey);

        // Organiza os produtos pelo ID
        products.sort((a, b) => Number(a.id) - Number(b.id));
        productsCache = {
            items: products,
            expiresAt: Date.now() + PRODUCTS_CACHE_TTL_MS
        };

        console.log(`Encontrados ${products.length} produtos.`);

        // Resposta para o API Gateway
        return {
            statusCode: 200,

            headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'private, max-age=300'
            },

            body: JSON.stringify(products)
        };

    } catch (error) {

        console.error('Erro ao consultar produtos:', error);

        return {
            statusCode: 500,

            headers: {
                'Content-Type': 'application/json'
            },

            body: JSON.stringify({
                message: 'Não foi possível carregar os produtos.'
            })
        };

    }

};