const { GetCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { jsonResponse, requireStaffAuth } = require('../../shared/http');
const { ensureOrderCode } = require('../shared/order-code');
const { STORE_ID, formatOrder } = require('../shared/order-utils');

/**
 * Cria o handler da Lambda AdminGetOrder (GET /api/admin/orders/{orderId}).
 * Exige autenticação Cognito válida e pertencimento ao grupo STORE_STAFF.
 */
function createHandler(deps = {}) {
  return async (event) => {
    const staffCheck = requireStaffAuth(event);
    if (!staffCheck.ok) {
      return staffCheck.response;
    }

    const ordersTable = process.env.ORDERS_TABLE;
    const orderCodeCountersTable = process.env.ORDER_CODE_COUNTERS_TABLE;
    if (!ordersTable || !orderCodeCountersTable) {
      console.error('Variáveis de ambiente obrigatórias de pedidos não configuradas.');
      return jsonResponse(500, { message: 'Erro interno de configuração.' });
    }

    const storeId = process.env.STORE_ID || STORE_ID;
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
      if (!order || (order.storeId && order.storeId !== storeId)) {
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
          action: 'admin_get_order',
          staffUserId: staffCheck.auth.userId,
          orderId,
          status: orderWithCode.status,
        })
      );

      return jsonResponse(200, {
        order: formatOrder(orderWithCode, { includeCustomerDetails: true }),
      });
    } catch (error) {
      if (error?.code === 'ORDER_CODE_LIMIT_REACHED') {
        return jsonResponse(503, {
          message: 'O limite diário de pedidos com código curto foi atingido.',
        });
      }

      console.error('Erro ao consultar detalhes administrativos do pedido:', {
        action: 'admin_get_order',
        staffUserId: staffCheck.auth.userId,
        orderId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível consultar o pedido.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();
