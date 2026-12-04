const test = require('node:test');
const assert = require('node:assert/strict');
const { marshall } = require('@aws-sdk/util-dynamodb');
const { GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');

const {
  createHandler: createPublishOrderEventHandler,
} = require('../workers/publish-order-event/index');
const { createHandler: createProcessOrderHandler } = require('../workers/process-order/index');

test.beforeEach(() => {
  process.env.EVENT_BUS_NAME = 'CommerceEventBus';
  process.env.OUTBOX_TABLE = 'OutboxTableTest';
  process.env.ORDERS_TABLE = 'OrdersTableTest';
});

test('PublishOrderEvent publica evento OrderCreated no EventBridge e marca Outbox como PUBLISHED', async () => {
  const sentEvents = [];
  const updatedOutbox = [];

  const eventBridgeClient = {
    async send(command) {
      sentEvents.push(command.input);
      return {
        FailedEntryCount: 0,
        Entries: [{ EventId: 'eb-event-1' }],
      };
    },
  };

  const docClient = {
    async send(command) {
      if (command instanceof UpdateCommand) {
        updatedOutbox.push(command.input);
        return {};
      }
      throw new Error('Comando inesperado');
    },
  };

  const handler = createPublishOrderEventHandler({ eventBridgeClient, docClient });

  const streamEvent = {
    Records: [
      {
        eventName: 'INSERT',
        dynamodb: {
          SequenceNumber: 'seq-1',
          NewImage: marshall({
            eventId: 'order-123',
            source: 'doce-mel.orders',
            detailType: 'OrderCreated',
            status: 'PENDING',
            createdAt: '2026-12-03T12:00:00.000Z',
            detail: {
              orderId: 'order-123',
              userId: 'user-1',
              createdAt: '2026-12-03T12:00:00.000Z',
              totalCents: 1700,
            },
          }),
        },
      },
    ],
  };

  const result = await handler(streamEvent);
  assert.deepEqual(result, { batchItemFailures: [] });
  assert.equal(sentEvents.length, 1);
  assert.equal(sentEvents[0].Entries[0].EventBusName, 'CommerceEventBus');
  assert.equal(sentEvents[0].Entries[0].Source, 'doce-mel.orders');
  assert.equal(sentEvents[0].Entries[0].DetailType, 'OrderCreated');
  assert.equal(JSON.parse(sentEvents[0].Entries[0].Detail).orderId, 'order-123');
  assert.equal(updatedOutbox.length, 1);
});

test('PublishOrderEvent reporta falha parcial de lote quando EventBridge rejeita entrada', async () => {
  let callIndex = 0;

  const eventBridgeClient = {
    async send() {
      callIndex++;
      if (callIndex === 1) {
        return {
          FailedEntryCount: 1,
          Entries: [{ ErrorCode: 'InternalFailure', ErrorMessage: 'Falha simulada' }],
        };
      }
      return {
        FailedEntryCount: 0,
        Entries: [{ EventId: 'eb-ok-2' }],
      };
    },
  };

  const docClient = { async send() { return {}; } };
  const handler = createPublishOrderEventHandler({ eventBridgeClient, docClient });

  const result = await handler({
    Records: [
      {
        eventName: 'INSERT',
        dynamodb: {
          SequenceNumber: 'seq-fail',
          NewImage: marshall({
            eventId: 'ord-fail',
            source: 'doce-mel.orders',
            detailType: 'OrderCreated',
            status: 'PENDING',
            detail: { orderId: 'ord-fail' },
          }),
        },
      },
      {
        eventName: 'INSERT',
        dynamodb: {
          SequenceNumber: 'seq-ok',
          NewImage: marshall({
            eventId: 'ord-ok',
            source: 'doce-mel.orders',
            detailType: 'OrderCreated',
            status: 'PENDING',
            detail: { orderId: 'ord-ok' },
          }),
        },
      },
    ],
  });

  assert.deepEqual(result, {
    batchItemFailures: [{ itemIdentifier: 'seq-fail' }],
  });
});

test('ProcessOrder transiciona pedido PENDING -> PROCESSING -> RECEIVED com processedAt', async () => {
  const ordersMap = new Map([
    [
      'ord-100',
      {
        orderId: 'ord-100',
        userId: 'user-1',
        status: 'PENDING',
        totalCents: 2500,
        createdAt: '2026-12-03T12:00:00.000Z',
        updatedAt: '2026-12-03T12:00:00.000Z',
      },
    ],
  ]);

  const transitions = [];

  const docClient = {
    async send(command) {
      if (command instanceof GetCommand) {
        return { Item: ordersMap.get(command.input.Key.orderId) };
      }

      if (command instanceof UpdateCommand) {
        const order = ordersMap.get(command.input.Key.orderId);
        const fromStatus = command.input.ExpressionAttributeValues[':fromStatus'];
        const toStatus = command.input.ExpressionAttributeValues[':toStatus'];
        const now = command.input.ExpressionAttributeValues[':now'];

        if (!order || order.status !== fromStatus) {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }

        transitions.push(`${fromStatus}->${toStatus}`);
        order.status = toStatus;
        order.updatedAt = now;
        if (toStatus === 'RECEIVED') {
          order.processedAt = now;
        }
        return {};
      }
      throw new Error('Comando inesperado');
    },
  };

  const handler = createProcessOrderHandler({
    docClient,
    nowProvider: () => new Date('2026-12-03T12:05:00.000Z'),
  });

  const sqsEvent = {
    Records: [
      {
        messageId: 'msg-1',
        body: JSON.stringify({
          source: 'doce-mel.orders',
          'detail-type': 'OrderCreated',
          detail: {
            orderId: 'ord-100',
            userId: 'user-1',
            totalCents: 2500,
          },
        }),
      },
    ],
  };

  const result = await handler(sqsEvent);
  assert.deepEqual(result, { batchItemFailures: [] });
  assert.deepEqual(transitions, ['PENDING->PROCESSING', 'PROCESSING->RECEIVED']);
  assert.equal(ordersMap.get('ord-100').status, 'RECEIVED');
  assert.equal(ordersMap.get('ord-100').processedAt, '2026-12-03T12:05:00.000Z');
});

test('ProcessOrder trata mensagem duplicada de pedido já RECEIVED de forma idempotente', async () => {
  const ordersMap = new Map([
    [
      'ord-dup',
      {
        orderId: 'ord-dup',
        userId: 'user-1',
        status: 'RECEIVED',
        processedAt: '2026-12-03T12:05:00.000Z',
      },
    ],
  ]);

  let updateCalls = 0;

  const docClient = {
    async send(command) {
      if (command instanceof GetCommand) {
        return { Item: ordersMap.get(command.input.Key.orderId) };
      }
      if (command instanceof UpdateCommand) {
        updateCalls++;
        return {};
      }
      throw new Error('Comando inesperado');
    },
  };

  const handler = createProcessOrderHandler({ docClient });
  const result = await handler({
    Records: [
      {
        messageId: 'msg-dup',
        body: JSON.stringify({ detail: { orderId: 'ord-dup' } }),
      },
    ],
  });

  assert.deepEqual(result, { batchItemFailures: [] });
  assert.equal(updateCalls, 0);
});

test('ProcessOrder reporta apenas mensagens inválidas ou inexistentes em batchItemFailures', async () => {
  const ordersMap = new Map([
    ['ord-good', { orderId: 'ord-good', status: 'PENDING' }],
  ]);

  const docClient = {
    async send(command) {
      if (command instanceof GetCommand) {
        return { Item: ordersMap.get(command.input.Key.orderId) };
      }
      if (command instanceof UpdateCommand) {
        const order = ordersMap.get(command.input.Key.orderId);
        order.status = command.input.ExpressionAttributeValues[':toStatus'];
        return {};
      }
      throw new Error('Comando inesperado');
    },
  };

  const handler = createProcessOrderHandler({ docClient });
  const result = await handler({
    Records: [
      { messageId: 'msg-missing', body: JSON.stringify({ detail: { orderId: 'ord-unknown' } }) },
      { messageId: 'msg-bad-json', body: 'not-json' },
      { messageId: 'msg-good', body: JSON.stringify({ detail: { orderId: 'ord-good' } }) },
    ],
  });

  assert.deepEqual(result, {
    batchItemFailures: [
      { itemIdentifier: 'msg-missing' },
      { itemIdentifier: 'msg-bad-json' },
    ],
  });
  assert.equal(ordersMap.get('ord-good').status, 'RECEIVED');
});

