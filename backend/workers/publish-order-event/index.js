const { EventBridgeClient, PutEventsCommand } = require('@aws-sdk/client-eventbridge');
const { UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { unmarshall } = require('@aws-sdk/util-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');

let cachedEventBridgeClient = null;

function getEventBridgeClient() {
  if (!cachedEventBridgeClient) {
    cachedEventBridgeClient = new EventBridgeClient({});
  }
  return cachedEventBridgeClient;
}

/**
 * Cria o handler da Lambda PublishOrderEvent acionada pelo DynamoDB Stream da tabela Outbox.
 * Publica eventos no Amazon EventBridge e reporta falhas parciais de lote.
 *
 * @param {{
 *   eventBridgeClient?: EventBridgeClient,
 *   docClient?: import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient
 * }} [deps] Dependências injetadas para testes.
 */
function createHandler(deps = {}) {
  return async (event) => {
    const eventBusName = process.env.EVENT_BUS_NAME;
    const outboxTable = process.env.OUTBOX_TABLE;

    if (!eventBusName) {
      throw new Error('Variável de ambiente EVENT_BUS_NAME não configurada.');
    }

    const eventBridge = deps.eventBridgeClient || getEventBridgeClient();
    const docClient = deps.docClient || getDocumentClient();
    const batchItemFailures = [];

    for (const record of event?.Records ?? []) {
      const sequenceNumber = record?.dynamodb?.SequenceNumber;

      if (record.eventName !== 'INSERT' || !record?.dynamodb?.NewImage) {
        continue;
      }

      try {
        const outboxItem = unmarshall(record.dynamodb.NewImage);

        if (outboxItem.status === 'PUBLISHED') {
          continue;
        }

        const publishResult = await eventBridge.send(
          new PutEventsCommand({
            Entries: [
              {
                EventBusName: eventBusName,
                Source: outboxItem.source,
                DetailType: outboxItem.detailType,
                Detail: JSON.stringify(outboxItem.detail),
                Time: outboxItem.createdAt ? new Date(outboxItem.createdAt) : new Date(),
              },
            ],
          })
        );

        const failedCount = publishResult?.FailedEntryCount ?? 0;
        const firstEntry = publishResult?.Entries?.[0];

        if (failedCount > 0 || !firstEntry?.EventId) {
          throw new Error(
            firstEntry?.ErrorMessage || firstEntry?.ErrorCode || 'Falha no PutEvents do EventBridge.'
          );
        }

        if (outboxTable && outboxItem.eventId) {
          try {
            await docClient.send(
              new UpdateCommand({
                TableName: outboxTable,
                Key: { eventId: outboxItem.eventId },
                UpdateExpression: 'SET #status = :published, publishedAt = :now, eventBridgeId = :ebId',
                ConditionExpression: 'attribute_exists(eventId)',
                ExpressionAttributeNames: { '#status': 'status' },
                ExpressionAttributeValues: {
                  ':published': 'PUBLISHED',
                  ':now': new Date().toISOString(),
                  ':ebId': firstEntry.EventId,
                },
              })
            );
          } catch (markError) {
            // Não invalida a publicação já confirmada no EventBridge
            console.warn('Não foi possível marcar evento Outbox como PUBLISHED:', {
              eventId: outboxItem.eventId,
              errorName: markError?.name,
            });
          }
        }

        console.log(
          JSON.stringify({
            action: 'publish_order_event',
            eventId: outboxItem.eventId,
            detailType: outboxItem.detailType,
            eventBridgeId: firstEntry.EventId,
          })
        );
      } catch (error) {
        console.error('Erro ao publicar evento Outbox no EventBridge:', {
          action: 'publish_order_event_failed',
          sequenceNumber,
          errorName: error?.name,
          errorMessage: error?.message,
        });

        if (sequenceNumber) {
          batchItemFailures.push({ itemIdentifier: sequenceNumber });
        }
      }
    }

    return { batchItemFailures };
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();

