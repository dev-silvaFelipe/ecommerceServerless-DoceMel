/**
 * Migra storeId de pedidos antigos para que apareçam no StoreOrdersIndex.
 * O modo padrão é somente leitura; gravações exigem --apply e --confirm DOCE_MEL.
 */
const { ScanCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../shared/dynamodb');

const DEFAULT_STORE_ID = 'DOCE_MEL';

async function backfillMissingStoreId({
  docClient,
  tableName,
  storeId = DEFAULT_STORE_ID,
  apply = false,
}) {
  if (!docClient || typeof docClient.send !== 'function') {
    throw new TypeError('docClient com método send é obrigatório.');
  }
  if (typeof tableName !== 'string' || !tableName.trim()) {
    throw new TypeError('tableName é obrigatório.');
  }
  if (typeof storeId !== 'string' || !storeId.trim()) {
    throw new TypeError('storeId é obrigatório.');
  }

  let lastEvaluatedKey;
  let scannedCount = 0;
  let candidateCount = 0;
  let updatedCount = 0;
  let changedCount = 0;

  do {
    const response = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        ProjectionExpression: '#orderId',
        FilterExpression: 'attribute_not_exists(#storeId)',
        ExpressionAttributeNames: {
          '#orderId': 'orderId',
          '#storeId': 'storeId',
        },
        ExclusiveStartKey: lastEvaluatedKey,
      })
    );

    scannedCount += response.ScannedCount || 0;
    for (const order of response.Items || []) {
      if (typeof order.orderId !== 'string' || !order.orderId.trim()) {
        throw new Error('Pedido legado sem orderId válido; migração interrompida.');
      }

      candidateCount += 1;
      if (!apply) continue;

      try {
        await docClient.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { orderId: order.orderId },
            UpdateExpression: 'SET #storeId = :storeId',
            ConditionExpression: 'attribute_not_exists(#storeId)',
            ExpressionAttributeNames: {
              '#storeId': 'storeId',
            },
            ExpressionAttributeValues: {
              ':storeId': storeId,
            },
          })
        );
        updatedCount += 1;
      } catch (error) {
        if (error?.name !== 'ConditionalCheckFailedException') {
          throw error;
        }
        changedCount += 1;
      }
    }

    lastEvaluatedKey = response.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return {
    scannedCount,
    candidateCount,
    updatedCount,
    changedCount,
    apply,
    storeId,
  };
}

async function main(args = process.argv.slice(2)) {
  const tableName = (process.env.ORDERS_TABLE || '').trim();
  const storeId = (process.env.STORE_ID || DEFAULT_STORE_ID).trim();
  const apply = args.includes('--apply');
  const confirmIndex = args.indexOf('--confirm');
  const confirmedStoreId = confirmIndex >= 0 ? args[confirmIndex + 1] : undefined;

  if (args.some((arg) => !['--apply', '--confirm', confirmedStoreId].includes(arg))) {
    throw new Error('Uso: node seed/backfill-order-store-id.js [--apply --confirm DOCE_MEL]');
  }
  if (!tableName) {
    throw new Error('Informe ORDERS_TABLE com o nome da tabela de pedidos.');
  }
  if (confirmIndex >= 0 && !apply) {
    throw new Error('--confirm só pode ser usado junto com --apply.');
  }
  if (apply && confirmedStoreId !== storeId) {
    throw new Error(`Para gravar, confirme explicitamente com --confirm ${storeId}.`);
  }

  const result = await backfillMissingStoreId({
    docClient: getDocumentClient(),
    tableName,
    storeId,
    apply,
  });

  console.log(JSON.stringify(result, null, 2));
  if (!apply) {
    console.log('Modo de simulação: nenhum pedido foi alterado.');
    console.log(`Para aplicar, execute novamente com --apply --confirm ${storeId}.`);
  }
  return result;
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Falha ao migrar storeId dos pedidos:', error?.name, error?.message);
    process.exitCode = 1;
  });
}

module.exports = {
  backfillMissingStoreId,
  main,
};
