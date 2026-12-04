const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');

let cachedDocClient = null;

/**
 * Cria ou reutiliza uma instância configurada do DynamoDBDocumentClient.
 * Permite reutilização de conexões entre invocações quentes da AWS Lambda.
 *
 * @returns {DynamoDBDocumentClient} Cliente de documentos do DynamoDB.
 */
function getDocumentClient() {
  if (!cachedDocClient) {
    const client = new DynamoDBClient({});
    cachedDocClient = DynamoDBDocumentClient.from(client, {
      marshallOptions: {
        removeUndefinedValues: true,
      },
    });
  }

  return cachedDocClient;
}

module.exports = {
  getDocumentClient,
};

