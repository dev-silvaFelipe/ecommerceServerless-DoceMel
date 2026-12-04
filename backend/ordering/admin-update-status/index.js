const { randomUUID } = require('node:crypto');
const {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} = require('@aws-sdk/client-cognito-identity-provider');
const {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
} = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const {
  jsonResponse,
  requireStaffAuth,
  parseJsonBody,
} = require('../../shared/http');
const { ensureOrderCode } = require('../shared/order-code');
const {
  STORE_ID,
  ADMIN_ALLOWED_TARGET_STATUSES,
  ORDER_EVENT_SOURCE,
  ORDER_STATUS_UPDATED_DETAIL_TYPE,
  canTransitionOrderStatus,
  formatOrder,
} = require('../shared/order-utils');

const OUTBOX_TTL_SECONDS = 24 * 60 * 60;
const TARGET_STATUS_SET = new Set(ADMIN_ALLOWED_TARGET_STATUSES);

let cachedCognitoClient = null;

function getCognitoClient() {
  if (!cachedCognitoClient) {
    cachedCognitoClient = new CognitoIdentityProviderClient({});
  }
  return cachedCognitoClient;
}

async function resolveStaffEmail({ cognitoClient, userPoolId, userId, claims }) {
  if (typeof claims?.email === 'string' && claims.email.trim()) {
    return claims.email.trim();
  }

  if (!userPoolId) {
    return null;
  }

  try {
    const client = cognitoClient || getCognitoClient();
    const res = await client.send(
      new AdminGetUserCommand({
        UserPoolId: userPoolId,
        Username: userId,
      })
    );
    const emailAttr = (res?.UserAttributes ?? []).find((a) => a.Name === 'email');
    return emailAttr?.Value || null;
  } catch {
    return null;
  }
}

/**
 * Cria o handler da Lambda AdminUpdateOrderStatus (PATCH /api/admin/orders/{orderId}/status).
 * Valida grupo STORE_STAFF, máquina de estados do pedido e registra histórico + Outbox.
 */
function createHandler(deps = {}) {
  const generateId = deps.generateId || randomUUID;
  const nowProvider = deps.nowProvider || (() => new Date());

  return async (event) => {
    const staffCheck = requireStaffAuth(event);
    if (!staffCheck.ok) {
      return staffCheck.response;
    }

    const ordersTable = process.env.ORDERS_TABLE;
    const orderCodeCountersTable = process.env.ORDER_CODE_COUNTERS_TABLE;
    const outboxTable = process.env.OUTBOX_TABLE;
    const userPoolId = process.env.USER_POOL_ID || '';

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

    const bodyResult = parseJsonBody(event);
    if (!bodyResult.ok) {
      return jsonResponse(400, { message: bodyResult.message });
    }

    const rawNextStatus = bodyResult.data.status;
    if (typeof rawNextStatus !== 'string' || !rawNextStatus.trim()) {
      return jsonResponse(400, {
        message: 'O campo status é obrigatório.',
      });
    }

    const nextStatus = rawNextStatus.trim().toUpperCase();
    if (!TARGET_STATUS_SET.has(nextStatus)) {
      return jsonResponse(400, {
        message: `Status inválido. Valores permitidos: ${ADMIN_ALLOWED_TARGET_STATUSES.join(', ')}.`,
      });
    }

    try {
      const docClient = deps.docClient || getDocumentClient();

      const getResult = await docClient.send(
        new GetCommand({
          TableName: ordersTable,
          Key: { orderId },
        })
      );

      const currentOrder = getResult.Item;
      if (!currentOrder || (currentOrder.storeId && currentOrder.storeId !== storeId)) {
        return jsonResponse(404, {
          message: 'Pedido não encontrado.',
        });
      }

      if (!canTransitionOrderStatus(currentOrder.status, nextStatus)) {
        return jsonResponse(400, {
          message: `Transição de status inválida: não é permitido alterar de ${currentOrder.status} para ${nextStatus}.`,
        });
      }

      const nowDate = nowProvider();
      const nowIso = nowDate.toISOString();
      const staffEmail = await resolveStaffEmail({
        cognitoClient: deps.cognitoClient,
        userPoolId,
        userId: staffCheck.auth.userId,
        claims: staffCheck.auth.claims,
      });

      const updatedBy = {
        userId: staffCheck.auth.userId,
        email: staffEmail,
        role: 'STORE_STAFF',
      };

      const historyEntry = {
        previousStatus: currentOrder.status,
        newStatus: nextStatus,
        updatedAt: nowIso,
        updatedBy,
      };

      const existingHistory = Array.isArray(currentOrder.statusHistory)
        ? currentOrder.statusHistory
        : [];
      const nextHistory = [...existingHistory, historyEntry];

      if (outboxTable) {
        const eventId = `${orderId}#status#${generateId()}`;
        const expiresAtEpoch = Math.floor(nowDate.getTime() / 1000) + OUTBOX_TTL_SECONDS;

        await docClient.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: ordersTable,
                  Key: { orderId },
                  UpdateExpression:
                    'SET #status = :nextStatus, updatedAt = :now, updatedBy = :updatedBy, storeId = if_not_exists(storeId, :storeId), statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntries)',
                  ConditionExpression: 'attribute_exists(orderId) AND #status = :expectedStatus',
                  ExpressionAttributeNames: {
                    '#status': 'status',
                  },
                  ExpressionAttributeValues: {
                    ':nextStatus': nextStatus,
                    ':expectedStatus': currentOrder.status,
                    ':now': nowIso,
                    ':updatedBy': updatedBy,
                    ':storeId': storeId,
                    ':emptyList': [],
                    ':historyEntries': [historyEntry],
                  },
                },
              },
              {
                Put: {
                  TableName: outboxTable,
                  Item: {
                    eventId,
                    aggregateType: 'Order',
                    aggregateId: orderId,
                    source: ORDER_EVENT_SOURCE,
                    detailType: ORDER_STATUS_UPDATED_DETAIL_TYPE,
                    detail: {
                      orderId,
                      orderCode: currentOrder.orderCode || null,
                      storeId,
                      userId: currentOrder.userId,
                      previousStatus: currentOrder.status,
                      newStatus: nextStatus,
                      updatedAt: nowIso,
                      updatedBy,
                    },
                    status: 'PENDING',
                    createdAt: nowIso,
                    expiresAt: expiresAtEpoch,
                  },
                  ConditionExpression: 'attribute_not_exists(eventId)',
                },
              },
            ],
          })
        );
      } else {
        await docClient.send(
          new UpdateCommand({
            TableName: ordersTable,
            Key: { orderId },
            UpdateExpression:
              'SET #status = :nextStatus, updatedAt = :now, updatedBy = :updatedBy, storeId = if_not_exists(storeId, :storeId), statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntries)',
            ConditionExpression: 'attribute_exists(orderId) AND #status = :expectedStatus',
            ExpressionAttributeNames: {
              '#status': 'status',
            },
            ExpressionAttributeValues: {
              ':nextStatus': nextStatus,
              ':expectedStatus': currentOrder.status,
              ':now': nowIso,
              ':updatedBy': updatedBy,
              ':storeId': storeId,
              ':emptyList': [],
              ':historyEntries': [historyEntry],
            },
          })
        );
      }

      const updatedOrder = await ensureOrderCode(
        docClient,
        ordersTable,
        orderCodeCountersTable,
        {
          ...currentOrder,
          storeId: currentOrder.storeId || storeId,
          status: nextStatus,
          updatedAt: nowIso,
          updatedBy,
          statusHistory: nextHistory,
        }
      );

      console.log(
        JSON.stringify({
          action: 'admin_update_order_status',
          staffUserId: staffCheck.auth.userId,
          orderId,
          previousStatus: currentOrder.status,
          newStatus: nextStatus,
          outboxEnabled: Boolean(outboxTable),
        })
      );

      return jsonResponse(200, {
        message: 'Status do pedido atualizado com sucesso.',
        order: formatOrder(updatedOrder, { includeCustomerDetails: true }),
      });
    } catch (error) {
      if (
        error?.name === 'ConditionalCheckFailedException' ||
        error?.name === 'TransactionCanceledException'
      ) {
        return jsonResponse(409, {
          message: 'O status do pedido foi alterado concorrentemente. Atualize a listagem e tente novamente.',
        });
      }

      console.error('Erro ao atualizar status administrativo do pedido:', {
        action: 'admin_update_order_status',
        staffUserId: staffCheck.auth.userId,
        orderId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível atualizar o status do pedido.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();
