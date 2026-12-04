const test = require('node:test');
const assert = require('node:assert/strict');
const { ScanCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const {
  backfillMissingStoreId,
  main: runBackfillCli,
} = require('../seed/backfill-order-store-id');

test('Backfill em modo simulação percorre pedidos legados sem enviar updates', async () => {
  const commands = [];
  const pages = [
    {
      ScannedCount: 3,
      Items: [{ orderId: 'legacy-1' }],
      LastEvaluatedKey: { orderId: 'legacy-1' },
    },
    {
      ScannedCount: 2,
      Items: [{ orderId: 'legacy-2' }],
    },
  ];
  const docClient = {
    async send(command) {
      commands.push(command);
      if (command instanceof ScanCommand) {
        return pages.shift();
      }
      throw new Error('O modo simulação não deve escrever.');
    },
  };

  const result = await backfillMissingStoreId({
    docClient,
    tableName: 'Orders',
  });

  assert.deepEqual(result, {
    scannedCount: 5,
    candidateCount: 2,
    updatedCount: 0,
    changedCount: 0,
    apply: false,
    storeId: 'DOCE_MEL',
  });
  assert.equal(commands.length, 2);
  assert.equal(commands[0].input.FilterExpression, 'attribute_not_exists(#storeId)');
  assert.equal(commands[0].input.ExpressionAttributeNames['#storeId'], 'storeId');
  assert.deepEqual(commands[1].input.ExclusiveStartKey, { orderId: 'legacy-1' });
});

test('Backfill aplica storeId com condição contra atualizações concorrentes', async () => {
  const updates = [];
  const docClient = {
    async send(command) {
      if (command instanceof ScanCommand) {
        return {
          ScannedCount: 1,
          Items: [{ orderId: 'legacy-1' }],
        };
      }
      if (command instanceof UpdateCommand) {
        updates.push(command.input);
        return {};
      }
      throw new Error(`Comando não esperado: ${command.constructor.name}`);
    },
  };

  const result = await backfillMissingStoreId({
    docClient,
    tableName: 'Orders',
    apply: true,
  });

  assert.equal(result.updatedCount, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].Key.orderId, 'legacy-1');
  assert.equal(updates[0].ExpressionAttributeValues[':storeId'], 'DOCE_MEL');
  assert.equal(updates[0].ConditionExpression, 'attribute_not_exists(#storeId)');
  assert.equal(updates[0].ExpressionAttributeNames['#storeId'], 'storeId');
});

test('CLI recusa escrita sem confirmação explícita antes de acessar o DynamoDB', async () => {
  const originalTable = process.env.ORDERS_TABLE;
  const originalStoreId = process.env.STORE_ID;
  process.env.ORDERS_TABLE = 'Orders';
  process.env.STORE_ID = 'DOCE_MEL';

  try {
    await assert.rejects(
      runBackfillCli(['--apply']),
      /confirme explicitamente com --confirm DOCE_MEL/
    );
  } finally {
    if (originalTable === undefined) delete process.env.ORDERS_TABLE;
    else process.env.ORDERS_TABLE = originalTable;
    if (originalStoreId === undefined) delete process.env.STORE_ID;
    else process.env.STORE_ID = originalStoreId;
  }
});
