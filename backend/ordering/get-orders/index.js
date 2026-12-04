const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { jsonResponse, getAuthenticatedUserId, parsePositiveInteger } = require('../../shared/http');
const { ensureOrderCode } = require('../shared/order-code');
const { formatOrder } = require('../shared/order-utils');

/**
 * Codifica a chave de paginação do GSI UserOrdersIndex em Base64URL.
 */
function encodeNextToken(key) {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

/**
 * Decodifica o token de paginação e valida que pertence ao mesmo usuário autenticado.
 */
function decodeNextToken(token, userId) {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.userId !== userId ||
      typeof parsed.orderId !== 'string' ||
      typeof parsed.createdAt !== 'string'
    ) {
      return null;
    }

    return {
      userId: parsed.userId,
      orderId: parsed.orderId,
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

/**
 * Cria o handler da Lambda GetOrders (GET /api/orders).
 */
function createHandler(deps = {}) {
  return async (event) => {
    const userId = getAuthenticatedUserId(event);
    if (!userId) {
      return jsonResponse(401, { message: 'Usuário não autenticado.' });
    }

    const ordersTable = process.env.ORDERS_TABLE;
    const orderCodeCountersTable = process.env.ORDER_CODE_COUNTERS_TABLE;
    if (!ordersTable || !orderCodeCountersTable) {
      console.error('Variáveis de ambiente obrigatórias de pedidos não configuradas.');
      return jsonResponse(500, { message: 'Erro interno de configuração.' });
    }

    const queryParams = event?.queryStringParameters || {};
    let limit = 20;

    if (queryParams.limit !== undefined) {
      const parsedLimit = parsePositiveInteger(queryParams.limit);
      if (!parsedLimit || parsedLimit > 50) {
        return jsonResponse(400, {
          message: 'Parâmetro limit deve ser um número inteiro entre 1 e 50.',
        });
      }
      limit = parsedLimit;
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

      // Consulta o GSI UserOrdersIndex ordenado do mais recente para o mais antigo
      const response = await docClient.send(
        new QueryCommand({
          TableName: ordersTable,
          IndexName: 'UserOrdersIndex',
          KeyConditionExpression: 'userId = :userId',
          ExpressionAttributeValues: {
            ':userId': userId,
          },
          ScanIndexForward: false,
          Limit: limit,
          ExclusiveStartKey: exclusiveStartKey,
        })
      );

      const ordersWithCodes = await Promise.all(
        (response.Items ?? []).map((order) =>
          ensureOrderCode(docClient, ordersTable, orderCodeCountersTable, order)
        )
      );
      const orders = ordersWithCodes.map(formatOrder);
      const payload = { orders };

      if (response.LastEvaluatedKey) {
        payload.nextToken = encodeNextToken(response.LastEvaluatedKey);
      }

      console.log(
        JSON.stringify({
          action: 'list_orders',
          userId,
          returnedCount: orders.length,
        })
      );

      return jsonResponse(200, payload);
    } catch (error) {
      if (error?.code === 'ORDER_CODE_LIMIT_REACHED') {
        return jsonResponse(503, {
          message: 'O limite diário de pedidos com código curto foi atingido.',
        });
      }

      console.error('Erro ao listar pedidos do usuário:', {
        action: 'list_orders',
        userId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível listar seus pedidos.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();

