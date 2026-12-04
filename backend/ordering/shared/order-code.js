const { UpdateCommand } = require('@aws-sdk/lib-dynamodb');

const MAX_DAILY_ORDER_CODES = 9999;
const STORE_TIME_ZONE = 'America/Recife';
const ORDER_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: STORE_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function getStoreDateKey(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error('Data inválida para gerar o código do pedido.');
  }

  const parts = Object.fromEntries(
    ORDER_DATE_FORMATTER.formatToParts(date).map(({ type, value }) => [type, value])
  );

  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Reserva atomicamente um código de quatro dígitos, único por dia na loja.
 */
async function allocateDailyOrderCode(docClient, countersTable, date) {
  const dateKey = getStoreDateKey(date);

  let response;
  try {
    response = await docClient.send(
      new UpdateCommand({
        TableName: countersTable,
        Key: { date: dateKey },
        UpdateExpression: 'ADD #sequence :increment',
        ConditionExpression: 'attribute_not_exists(#sequence) OR #sequence < :maximum',
        ExpressionAttributeNames: {
          '#sequence': 'sequence',
        },
        ExpressionAttributeValues: {
          ':increment': 1,
          ':maximum': MAX_DAILY_ORDER_CODES,
        },
        ReturnValues: 'UPDATED_NEW',
      })
    );
  } catch (error) {
    if (error?.name === 'ConditionalCheckFailedException') {
      const limitError = new Error('O limite diário de códigos de pedidos foi atingido.');
      limitError.code = 'ORDER_CODE_LIMIT_REACHED';
      throw limitError;
    }
    throw error;
  }

  const sequence = Number(response.Attributes?.sequence);
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > MAX_DAILY_ORDER_CODES) {
    throw new Error('Não foi possível gerar um código válido para o pedido.');
  }

  return String(sequence).padStart(4, '0');
}

/**
 * Atribui um código aos pedidos anteriores à introdução do código curto.
 */
async function ensureOrderCode(docClient, ordersTable, countersTable, order) {
  if (typeof order.orderCode === 'string' && /^\d{4}$/.test(order.orderCode)) {
    return order;
  }

  if (order.orderCode !== undefined && order.orderCode !== null) {
    throw new Error('O pedido possui um código em formato inválido.');
  }

  const orderDate = new Date(order.createdAt);
  const orderCode = await allocateDailyOrderCode(docClient, countersTable, orderDate);
  const response = await docClient.send(
    new UpdateCommand({
      TableName: ordersTable,
      Key: { orderId: order.orderId },
      UpdateExpression: 'SET orderCode = if_not_exists(orderCode, :orderCode)',
      ConditionExpression: 'attribute_exists(orderId) AND attribute_exists(userId)',
      ExpressionAttributeValues: {
        ':orderCode': orderCode,
      },
      ReturnValues: 'ALL_NEW',
    })
  );

  if (!response.Attributes) {
    throw new Error('Não foi possível atualizar o código do pedido.');
  }

  return response.Attributes;
}

module.exports = {
  allocateDailyOrderCode,
  ensureOrderCode,
};
