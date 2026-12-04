const { GetCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { jsonResponse, getAuthenticatedUserId } = require('../../shared/http');
const { ensureOrderCode } = require('../shared/order-code');
const { formatOrder } = require('../shared/order-utils');

/**
 * Cria o handler da Lambda GetOrder (GET /api/orders/{orderId}).
 * Garante isolamento rigoroso: pedidos de outros usuários retornam 404.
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

    const rawOrderId = event?.pathParameters?.orderId;
    const orderId = typeof rawOrderId === 'string' ? rawOrderId.trim() : '';

    if (!orderId || orderId.length > 128) {
      return jsonResponse(400, {
        message: 'orderId informado na rota é inválido.',
      });
    }

    try {
      const docClient = deps.docClient || getDocumentClient();

      const response = await docClient.send(
        new GetCommand({
          TableName: ordersTable,
          Key: { orderId },
        })
      );

      const order = response.Item;

      // Retorna 404 tanto para inexistente quanto para pedido pertencente a outro usuário
      if (!order || order.userId !== userId) {
        return jsonResponse(404, {
          message: 'Pedido não encontrado.',
        });
      }

      const orderWithCode = await ensureOrderCode(
        docClient,
        ordersTable,
        orderCodeCountersTable,
        order
      );

      console.log(
        JSON.stringify({
          action: 'get_order',
          userId,
          orderId,
          status: order.status,
        })
      );

      return jsonResponse(200, {
        order: formatOrder(orderWithCode),
      });
    } catch (error) {
      if (error?.code === 'ORDER_CODE_LIMIT_REACHED') {
        return jsonResponse(503, {
          message: 'O limite diário de pedidos com código curto foi atingido.',
        });
      }

      console.error('Erro ao consultar pedido:', {
        action: 'get_order',
        userId,
        orderId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível consultar os detalhes do pedido.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();

