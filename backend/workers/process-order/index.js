const { GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { STORE_ID, ORDER_STATUS } = require('../../ordering/shared/order-utils');

const ALREADY_INGESTED_STATUSES = new Set([
  ORDER_STATUS.RECEIVED,
  ORDER_STATUS.PREPARING,
  ORDER_STATUS.READY,
  ORDER_STATUS.DELIVERED,
  ORDER_STATUS.CANCELLED,
]);

/**
 * Extrai o orderId do corpo da mensagem SQS vinda do EventBridge.
 *
 * @param {string} rawBody Corpo serializado da mensagem SQS.
 * @returns {string | null} Identificador do pedido ou null se ausente.
 */
function extractOrderIdFromMessage(rawBody) {
  const parsed = JSON.parse(rawBody);
  const candidate = parsed?.detail?.orderId ?? parsed?.orderId;

  if (typeof candidate !== 'string') {
    return null;
  }

  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Executa a transição condicional de status do pedido no DynamoDB.
 */
async function transitionOrderStatus(
  docClient,
  ordersTable,
  orderId,
  fromStatus,
  toStatus,
  nowIso,
  storeId
) {
  const isFinalReceived = toStatus === ORDER_STATUS.RECEIVED;
  const historyEntry = {
    previousStatus: fromStatus,
    newStatus: toStatus,
    updatedAt: nowIso,
    updatedBy: {
      userId: 'system:process-order',
      role: 'SYSTEM',
    },
  };

  await docClient.send(
    new UpdateCommand({
      TableName: ordersTable,
      Key: { orderId },
      UpdateExpression: isFinalReceived
        ? 'SET #status = :toStatus, updatedAt = :now, processedAt = :now, storeId = if_not_exists(storeId, :storeId), statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntries)'
        : 'SET #status = :toStatus, updatedAt = :now, storeId = if_not_exists(storeId, :storeId), statusHistory = list_append(if_not_exists(statusHistory, :emptyList), :historyEntries)',
      ConditionExpression: '#status = :fromStatus',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':fromStatus': fromStatus,
        ':toStatus': toStatus,
        ':now': nowIso,
        ':storeId': storeId,
        ':emptyList': [],
        ':historyEntries': [historyEntry],
      },
    })
  );
}

/**
 * Cria o handler da Lambda ProcessOrder acionada pela fila SQS OrderProcessingQueue.
 * Implementa processamento idempotente e retorno de falhas parciais (ReportBatchItemFailures).
 *
 * @param {{
 *   docClient?: import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient,
 *   nowProvider?: () => Date
 * }} [deps] Dependências injetadas para testes.
 */
function createHandler(deps = {}) {
  const nowProvider = deps.nowProvider || (() => new Date());

  return async (event) => {
    const ordersTable = process.env.ORDERS_TABLE;
    const storeId = process.env.STORE_ID || STORE_ID;
    if (!ordersTable) {
      throw new Error('Variável de ambiente ORDERS_TABLE não configurada.');
    }

    const docClient = deps.docClient || getDocumentClient();
    const batchItemFailures = [];

    for (const record of event?.Records ?? []) {
      const messageId = record?.messageId;

      try {
        const orderId = extractOrderIdFromMessage(record.body);
        if (!orderId) {
          throw new Error('Mensagem SQS sem orderId válido.');
        }

        const getResult = await docClient.send(
          new GetCommand({
            TableName: ordersTable,
            Key: { orderId },
          })
        );

        const order = getResult.Item;
        if (!order) {
          throw new Error(`Pedido ${orderId} não encontrado para processamento.`);
        }

        // Idempotência: se o pedido já atingiu RECEIVED ou estado posterior, descarta duplicidade
        if (ALREADY_INGESTED_STATUSES.has(order.status)) {
          console.log(
            JSON.stringify({
              action: 'process_order_duplicate_ignored',
              orderId,
              messageId,
              status: order.status,
            })
          );
          continue;
        }

        if (order.status === ORDER_STATUS.PENDING) {
          await transitionOrderStatus(
            docClient,
            ordersTable,
            orderId,
            ORDER_STATUS.PENDING,
            ORDER_STATUS.PROCESSING,
            nowProvider().toISOString(),
            storeId
          );
        }

        const processedIso = nowProvider().toISOString();
        await transitionOrderStatus(
          docClient,
          ordersTable,
          orderId,
          ORDER_STATUS.PROCESSING,
          ORDER_STATUS.RECEIVED,
          processedIso,
          storeId
        );

        console.log(
          JSON.stringify({
            action: 'process_order_received',
            orderId,
            messageId,
            previousStatus: order.status,
            newStatus: ORDER_STATUS.RECEIVED,
            processedAt: processedIso,
          })
        );
      } catch (error) {
        // Verifica se uma corrida paralela já concluiu o processamento deste pedido
        if (error?.name === 'ConditionalCheckFailedException') {
          try {
            const orderId = extractOrderIdFromMessage(record.body);
            if (orderId) {
              const latest = await docClient.send(
                new GetCommand({ TableName: ordersTable, Key: { orderId } })
              );
              if (latest.Item?.status === ORDER_STATUS.RECEIVED) {
                console.log(
                  JSON.stringify({
                    action: 'process_order_concurrent_duplicate_ignored',
                    orderId,
                    messageId,
                  })
                );
                continue;
              }
            }
          } catch {
            // Prossegue para reportar falha parcial e tentar novamente via SQS
          }
        }

        console.error('Erro ao processar mensagem do pedido:', {
          action: 'process_order_failed',
          messageId,
          errorName: error?.name,
          errorMessage: error?.message,
        });

        if (messageId) {
          batchItemFailures.push({ itemIdentifier: messageId });
        }
      }
    }

    return { batchItemFailures };
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();

