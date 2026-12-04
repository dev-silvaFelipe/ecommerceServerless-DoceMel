const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { jsonResponse, getAuthenticatedUserId, parsePositiveInteger } = require('../../shared/http');
const { formatCartItem } = require('../shared/validation');

/**
 * Codifica a chave de paginação do DynamoDB em Base64URL para tráfego seguro na URL.
 *
 * @param {Record<string, unknown>} key Chave retornada em LastEvaluatedKey.
 * @returns {string} Token opaco de paginação.
 */
function encodeNextToken(key) {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

/**
 * Decodifica o token de paginação e valida se pertence ao mesmo usuário autenticado.
 *
 * @param {string} token Token recebido via query string.
 * @param {string} userId Identificador `sub` do usuário autenticado.
 * @returns {Record<string, unknown> | null} Chave inicial válida ou `null` quando inválida.
 */
function decodeNextToken(token, userId) {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.userId !== userId ||
      typeof parsed.productId !== 'number'
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      productId: parsed.productId,
    };
  } catch {
    return null;
  }
}

/**
 * Cria o handler da Lambda GetCart permitindo injeção do cliente DynamoDB em testes.
 *
 * @param {{ docClient?: import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient }} [deps] Dependências injetadas.
 * @returns {(event: object) => Promise<object>} Handler compatível com API Gateway HTTP API.
 */
function createHandler(deps = {}) {
  return async (event) => {
    const userId = getAuthenticatedUserId(event);
    if (!userId) {
      return jsonResponse(401, { message: 'Usuário não autenticado.' });
    }

    const cartsTable = process.env.CARTS_TABLE;
    if (!cartsTable) {
      console.error('Variável de ambiente CARTS_TABLE não configurada.');
      return jsonResponse(500, { message: 'Erro interno de configuração.' });
    }

    const queryParams = event?.queryStringParameters || {};
    let pageLimit = null;

    if (queryParams.limit !== undefined) {
      pageLimit = parsePositiveInteger(queryParams.limit);
      if (!pageLimit || pageLimit > 100) {
        return jsonResponse(400, {
          message: 'Parâmetro limit deve ser um número inteiro entre 1 e 100.',
        });
      }
    }

    let exclusiveStartKey;
    if (queryParams.nextToken !== undefined) {
      exclusiveStartKey = decodeNextToken(queryParams.nextToken, userId);
      if (!exclusiveStartKey) {
        return jsonResponse(400, { message: 'Token de paginação inválido.' });
      }
    }

    try {
      const docClient = deps.docClient || getDocumentClient();
      const items = [];
      let lastEvaluatedKey = exclusiveStartKey;

      // Quando `limit` é informado, retorna apenas uma página; caso contrário, percorre todas.
      do {
        const response = await docClient.send(
          new QueryCommand({
            TableName: cartsTable,
            KeyConditionExpression: 'userId = :userId',
            ExpressionAttributeValues: {
              ':userId': userId,
            },
            Limit: pageLimit ?? undefined,
            ExclusiveStartKey: lastEvaluatedKey,
          })
        );

        for (const item of response.Items ?? []) {
          items.push(formatCartItem(item));
        }

        lastEvaluatedKey = response.LastEvaluatedKey;
      } while (!pageLimit && lastEvaluatedKey);

      const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
      const payload = {
        items,
        totalItems: totalQuantity,
      };

      if (pageLimit && lastEvaluatedKey) {
        payload.nextToken = encodeNextToken(lastEvaluatedKey);
      }

      console.log(
        JSON.stringify({
          action: 'get_cart',
          userId,
          distinctProducts: items.length,
          totalItems: totalQuantity,
        })
      );

      return jsonResponse(200, payload);
    } catch (error) {
      console.error('Erro ao consultar carrinho:', {
        action: 'get_cart',
        userId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível consultar o carrinho.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();

