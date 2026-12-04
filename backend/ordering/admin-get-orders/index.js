const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const {
  jsonResponse,
  requireStaffAuth,
  parsePositiveInteger,
} = require('../../shared/http');
const { ensureOrderCode } = require('../shared/order-code');
const {
  STORE_ID,
  ORDER_STATUS,
  formatOrder,
} = require('../shared/order-utils');

const VALID_STATUS_FILTER_SET = new Set(Object.values(ORDER_STATUS));
const STORE_TIME_ZONE = 'America/Recife';

const STORE_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: STORE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function getStoreDayKey(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return null;
  }
  const parts = Object.fromEntries(
    STORE_DAY_FORMATTER.formatToParts(date).map(({ type, value }) => [type, value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function encodeNextToken(key) {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

function decodeNextToken(token, storeId) {
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.storeId !== storeId ||
      typeof parsed.orderId !== 'string' ||
      typeof parsed.createdAt !== 'string'
    ) {
      return null;
    }

    return {
      storeId: parsed.storeId,
      orderId: parsed.orderId,
      createdAt: parsed.createdAt,
    };
  } catch {
    return null;
  }
}

/**
 * Calcula indicadores reais da operação da loja a partir do índice StoreOrdersIndex.
 */
async function computeStoreSummary(docClient, ordersTable, storeId, nowDate) {
  const countsByStatus = {
    [ORDER_STATUS.PENDING]: 0,
    [ORDER_STATUS.PROCESSING]: 0,
    [ORDER_STATUS.RECEIVED]: 0,
    [ORDER_STATUS.PREPARING]: 0,
    [ORDER_STATUS.READY]: 0,
    [ORDER_STATUS.DELIVERED]: 0,
    [ORDER_STATUS.CANCELLED]: 0,
  };

  const todayKey = getStoreDayKey(nowDate);
  let totalOrders = 0;
  let todayOrders = 0;
  let todayTotalCents = 0;
  let todayDeliveredCents = 0;
  let lastEvaluatedKey;

  do {
    const response = await docClient.send(
      new QueryCommand({
        TableName: ordersTable,
        IndexName: 'StoreOrdersIndex',
        KeyConditionExpression: 'storeId = :storeId',
        ExpressionAttributeNames: {
          '#status': 'status',
        },
        ExpressionAttributeValues: {
          ':storeId': storeId,
        },
        ProjectionExpression: 'orderId, #status, totalCents, createdAt',
        ScanIndexForward: false,
        ExclusiveStartKey: lastEvaluatedKey,
      })
    );

    for (const item of response.Items ?? []) {
      totalOrders += 1;
      const status = item.status;
      if (Object.prototype.hasOwnProperty.call(countsByStatus, status)) {
        countsByStatus[status] += 1;
      }

      const itemDayKey = getStoreDayKey(new Date(item.createdAt));
      if (todayKey && itemDayKey === todayKey) {
        todayOrders += 1;
        const cents = Number(item.totalCents) || 0;
        if (status !== ORDER_STATUS.CANCELLED) {
          todayTotalCents += cents;
        }
        if (status === ORDER_STATUS.DELIVERED) {
          todayDeliveredCents += cents;
        }
      }
    }

    lastEvaluatedKey = response.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return {
    totalOrders,
    newOrders:
      countsByStatus[ORDER_STATUS.PENDING] +
      countsByStatus[ORDER_STATUS.PROCESSING] +
      countsByStatus[ORDER_STATUS.RECEIVED],
    preparingOrders: countsByStatus[ORDER_STATUS.PREPARING],
    readyOrders: countsByStatus[ORDER_STATUS.READY],
    completedOrders: countsByStatus[ORDER_STATUS.DELIVERED],
    cancelledOrders: countsByStatus[ORDER_STATUS.CANCELLED],
    todayOrders,
    todayTotalCents,
    todayDeliveredCents,
    countsByStatus,
  };
}

/**
 * Cria o handler da Lambda AdminGetOrders (GET /api/admin/orders).
 */
function createHandler(deps = {}) {
  const nowProvider = deps.nowProvider || (() => new Date());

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

    // storeId é sempre definido pelo backend, nunca aceito do cliente
    const storeId = process.env.STORE_ID || STORE_ID;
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

    let statusFilter = null;
    if (queryParams.status !== undefined && String(queryParams.status).trim() !== '') {
      const candidate = String(queryParams.status).trim().toUpperCase();
      if (!VALID_STATUS_FILTER_SET.has(candidate)) {
        return jsonResponse(400, {
          message: 'Filtro de status inválido.',
        });
      }
      statusFilter = candidate;
    }

    let exclusiveStartKey;
    if (queryParams.nextToken !== undefined && String(queryParams.nextToken).trim() !== '') {
      exclusiveStartKey = decodeNextToken(String(queryParams.nextToken).trim(), storeId);
      if (!exclusiveStartKey) {
        return jsonResponse(400, { message: 'Token de paginação inválido.' });
      }
    }

    const includeSummary = queryParams.includeSummary !== 'false';

    try {
      const docClient = deps.docClient || getDocumentClient();
      const collectedItems = [];
      let cursor = exclusiveStartKey;
      let hasMore = false;

      // Acumula até `limit` itens válidos quando há FilterExpression por status
      do {
        const remaining = limit - collectedItems.length;
        const queryInput = {
          TableName: ordersTable,
          IndexName: 'StoreOrdersIndex',
          KeyConditionExpression: 'storeId = :storeId',
          ExpressionAttributeValues: {
            ':storeId': storeId,
          },
          ScanIndexForward: false,
          Limit: statusFilter ? Math.max(remaining * 2, 20) : remaining,
          ExclusiveStartKey: cursor,
        };

        if (statusFilter) {
          queryInput.FilterExpression = '#status = :statusFilter';
          queryInput.ExpressionAttributeNames = { '#status': 'status' };
          queryInput.ExpressionAttributeValues[':statusFilter'] = statusFilter;
        }

        const response = await docClient.send(new QueryCommand(queryInput));
        const pageItems = response.Items ?? [];

        for (const item of pageItems) {
          if (collectedItems.length < limit) {
            collectedItems.push(item);
          }
        }

        if (collectedItems.length >= limit && pageItems.length > remaining) {
          const lastUsed = collectedItems[collectedItems.length - 1];
          cursor = {
            storeId: lastUsed.storeId || storeId,
            orderId: lastUsed.orderId,
            createdAt: lastUsed.createdAt,
          };
          hasMore = true;
          break;
        }

        cursor = response.LastEvaluatedKey;
        hasMore = Boolean(cursor);
      } while (collectedItems.length < limit && cursor);

      const ordersWithCodes = await Promise.all(
        collectedItems.map((order) =>
          ensureOrderCode(docClient, ordersTable, orderCodeCountersTable, order)
        )
      );

      const orders = ordersWithCodes.map((order) => formatOrder(order));

      const payload = { orders };

      if (hasMore && cursor) {
        payload.nextToken = encodeNextToken(cursor);
      }

      if (includeSummary) {
        payload.summary = await computeStoreSummary(
          docClient,
          ordersTable,
          storeId,
          nowProvider()
        );
      }

      console.log(
        JSON.stringify({
          action: 'admin_list_orders',
          staffUserId: staffCheck.auth.userId,
          storeId,
          statusFilter,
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

      console.error('Erro ao listar pedidos da loja:', {
        action: 'admin_list_orders',
        staffUserId: staffCheck.auth.userId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível listar os pedidos da loja.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();
