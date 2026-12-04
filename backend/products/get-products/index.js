const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');

const {
    DynamoDBDocumentClient,
    ScanCommand
} = require('@aws-sdk/lib-dynamodb');

// Criando o cliente do DynamoDB
const client = new DynamoDBClient({});

const dynamo = DynamoDBDocumentClient.from(client);

// Handler principal da Lambda
exports.handler = async (event) => {

    try {

        console.log('Consultando catálogo de produtos...');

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

        console.log(`Encontrados ${products.length} produtos.`);

        // Resposta para o API Gateway
        return {
            statusCode: 200,

            headers: {
                'Content-Type': 'application/json'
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