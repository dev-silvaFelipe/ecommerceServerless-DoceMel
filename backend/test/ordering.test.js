const test = require('node:test');
const assert = require('node:assert/strict');
const {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} = require('@aws-sdk/lib-dynamodb');

const { createHandler: createCheckoutHandler } = require('../ordering/checkout/index');
const { createHandler: createGetOrdersHandler } = require('../ordering/get-orders/index');
const { createHandler: createGetOrderHandler } = require('../ordering/get-order/index');

function makeJwtEvent({
  sub = 'user-1',
  tokenUse = 'access',
  body,
  headers,
  pathParameters,
  queryStringParameters,
} = {}) {
  return {
    requestContext: sub
      ? {
          authorizer: {
            jwt: {
              claims: {
                sub,
                token_use: tokenUse,
              },
            },
          },
        }
      : {},
    headers: headers || {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    pathParameters,
    queryStringParameters,
  };
}

/**
 * Simula o comportamento transacional e de leitura do DynamoDB para o Ordering Microservice.
 */
function createFakeOrderingDocClient({
  products = [],
  carts = [],
  orders = [],
  idempotency = [],
  outbox = [],
  failTransactionWith = null,
} = {}) {
  const productsMap = new Map(products.map((p) => [p.id, { ...p }]));
  const cartsMap = new Map(carts.map((c) => [`${c.userId}#${c.productId}`, { ...c }]));
  const ordersMap = new Map(orders.map((o) => [o.orderId, { ...o }]));
  const idempotencyMap = new Map(idempotency.map((i) => [i.idempotencyId, { ...i }]));
  const outboxMap = new Map(outbox.map((e) => [e.eventId, { ...e }]));
  const orderCodeCountersMap = new Map();

  return {
    cartsMap,
    ordersMap,
    idempotencyMap,
    outboxMap,
    orderCodeCountersMap,
    async send(command) {
      if (command instanceof QueryCommand) {
        if (command.input.IndexName === 'UserOrdersIndex') {
          const userId = command.input.ExpressionAttributeValues[':userId'];
          const userOrders = [...ordersMap.values()]
            .filter((o) => o.userId === userId)
            .sort((a, b) =>
              command.input.ScanIndexForward === false
                ? b.createdAt.localeCompare(a.createdAt)
                : a.createdAt.localeCompare(b.createdAt)
            );

          let startIndex = 0;
          if (command.input.ExclusiveStartKey) {
            const idx = userOrders.findIndex(
              (o) => o.orderId === command.input.ExclusiveStartKey.orderId
            );
            startIndex = idx >= 0 ? idx + 1 : userOrders.length;
          }

          const limit = command.input.Limit || 20;
          const page = userOrders.slice(startIndex, startIndex + limit);
          const hasMore = startIndex + limit < userOrders.length;
          const last = page[page.length - 1];

          return {
            Items: page,
            LastEvaluatedKey:
              hasMore && last
                ? { userId: last.userId, orderId: last.orderId, createdAt: last.createdAt }
                : undefined,
          };
        }

        const userId = command.input.ExpressionAttributeValues[':userId'];
        const userCart = [...cartsMap.values()].filter((c) => c.userId === userId);
        return { Items: userCart };
      }

      if (command instanceof BatchGetCommand) {
        const result = {};
        for (const [tableName, req] of Object.entries(command.input.RequestItems)) {
          result[tableName] = req.Keys.map((k) => productsMap.get(k.id)).filter(Boolean);
        }
        return { Responses: result };
      }

      if (command instanceof GetCommand) {
        const { TableName, Key } = command.input;
        if (TableName === process.env.ORDERS_TABLE) {
          return { Item: ordersMap.get(Key.orderId) };
        }
        if (TableName === process.env.IDEMPOTENCY_TABLE) {
          return { Item: idempotencyMap.get(Key.idempotencyId) };
        }
      }

      if (command instanceof UpdateCommand) {
        const { TableName, Key, ExpressionAttributeValues } = command.input;
        if (TableName === process.env.ORDER_CODE_COUNTERS_TABLE) {
          const currentSequence = orderCodeCountersMap.get(Key.date) || 0;
          const maximum = Number(ExpressionAttributeValues[':maximum']);
          if (currentSequence >= maximum) {
            const err = new Error('Daily order code limit reached');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }

          const sequence = currentSequence + Number(ExpressionAttributeValues[':increment']);
          orderCodeCountersMap.set(Key.date, sequence);
          return { Attributes: { sequence } };
        }

        if (TableName === process.env.ORDERS_TABLE) {
          const currentOrder = ordersMap.get(Key.orderId);
          if (!currentOrder?.userId) {
            const err = new Error('Order not found');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }

          const updatedOrder = {
            ...currentOrder,
            orderCode: currentOrder.orderCode || ExpressionAttributeValues[':orderCode'],
          };
          ordersMap.set(Key.orderId, updatedOrder);
          return { Attributes: updatedOrder };
        }
      }

      if (command instanceof TransactWriteCommand) {
        if (failTransactionWith) {
          throw failTransactionWith;
        }

        // Valida todas as condições antes de aplicar qualquer escrita (atomicidade)
        for (const op of command.input.TransactItems) {
          if (op.Put) {
            const { TableName, Item, ConditionExpression } = op.Put;
            if (
              TableName === process.env.IDEMPOTENCY_TABLE &&
              ConditionExpression?.includes('attribute_not_exists') &&
              idempotencyMap.has(Item.idempotencyId)
            ) {
              const err = new Error('TransactionCanceledException');
              err.name = 'TransactionCanceledException';
              throw err;
            }
          }

          if (op.Delete) {
            const { Key, ExpressionAttributeValues } = op.Delete;
            const cartKey = `${Key.userId}#${Key.productId}`;
            const current = cartsMap.get(cartKey);
            if (!current || current.quantity !== ExpressionAttributeValues[':expectedQty']) {
              const err = new Error('TransactionCanceledException');
              err.name = 'TransactionCanceledException';
              throw err;
            }
          }
        }

        for (const op of command.input.TransactItems) {
          if (op.Put) {
            const { TableName, Item } = op.Put;
            if (TableName === process.env.ORDERS_TABLE) {
              ordersMap.set(Item.orderId, { ...Item });
            } else if (TableName === process.env.IDEMPOTENCY_TABLE) {
              idempotencyMap.set(Item.idempotencyId, { ...Item });
            } else if (TableName === process.env.OUTBOX_TABLE) {
              outboxMap.set(Item.eventId, { ...Item });
            }
          } else if (op.Delete) {
            const { Key } = op.Delete;
            cartsMap.delete(`${Key.userId}#${Key.productId}`);
          }
        }

        return {};
      }

      throw new Error(`Comando não simulado: ${command.constructor.name}`);
    },
  };
}

test.beforeEach(() => {
  process.env.CARTS_TABLE = 'CartsTableTest';
  process.env.PRODUCTS_TABLE = 'ProductsTableTest';
  process.env.ORDERS_TABLE = 'OrdersTableTest';
  process.env.ORDER_CODE_COUNTERS_TABLE = 'OrderCodeCountersTableTest';
  process.env.IDEMPOTENCY_TABLE = 'IdempotencyTableTest';
  process.env.OUTBOX_TABLE = 'OutboxTableTest';
});

test('Checkout impede finalização quando o carrinho está vazio (400)', async () => {
  const docClient = createFakeOrderingDocClient();
  const handler = createCheckoutHandler({ docClient });

  const response = await handler(makeJwtEvent({ sub: 'user-1' }));
  assert.equal(response.statusCode, 400);
  assert.equal(docClient.ordersMap.size, 0);
});

test('Checkout recalcula preço no backend em centavos, cria snapshot e grava Outbox + limpa carrinho', async () => {
  const docClient = createFakeOrderingDocClient({
    products: [
      { id: 1, nome: 'Sorvete', preco: 8.5, imagem: './images/Anastasia.png' },
      { id: 6, nome: 'Picolé Trufado', preco: 3.9, imagem: './images/PicoleComCobertura.png' },
    ],
    carts: [
      { userId: 'user-1', productId: 1, quantity: 2 },
      { userId: 'user-1', productId: 6, quantity: 3 },
      { userId: 'user-2', productId: 1, quantity: 5 },
    ],
  });

  const handler = createCheckoutHandler({
    docClient,
    generateId: () => 'order-uuid-001',
    nowProvider: () => new Date('2026-12-03T12:00:00.000Z'),
  });

  // Mesmo se o cliente tentar enviar total falso ou userId falso, o backend ignora
  const response = await handler(
    makeJwtEvent({
      sub: 'user-1',
      headers: { 'Idempotency-Key': 'attempt-1' },
      body: { userId: 'attacker', totalCents: 1, preco: 0.01 },
    })
  );

  assert.equal(response.statusCode, 201);
  const body = JSON.parse(response.body);
  assert.equal(body.order.orderId, 'order-uuid-001');
  assert.equal(body.order.orderCode, '0001');
  assert.equal(body.order.status, 'PENDING');
  // (850 * 2) + (390 * 3) = 1700 + 1170 = 2870 centavos (sem erro de float)
  assert.equal(body.order.totalCents, 2870);
  assert.equal(body.order.items.length, 2);

  // Carrinho do usuário 1 foi limpo, mas o do usuário 2 permanece intacto
  assert.equal(docClient.cartsMap.has('user-1#1'), false);
  assert.equal(docClient.cartsMap.has('user-1#6'), false);
  assert.equal(docClient.cartsMap.has('user-2#1'), true);

  // Evento Outbox foi registrado atomicamente
  const outboxEvent = docClient.outboxMap.get('order-uuid-001');
  assert.ok(outboxEvent);
  assert.equal(outboxEvent.source, 'doce-mel.orders');
  assert.equal(outboxEvent.detailType, 'OrderCreated');
  assert.equal(outboxEvent.detail.totalCents, 2870);
  assert.equal(outboxEvent.detail.orderCode, '0001');
});

test('Checkout gera códigos de quatro dígitos únicos no mesmo dia', async () => {
  const docClient = createFakeOrderingDocClient({
    products: [{ id: 1, nome: 'Sorvete', preco: 8.5, imagem: './images/Anastasia.png' }],
    carts: [
      { userId: 'user-1', productId: 1, quantity: 1 },
      { userId: 'user-2', productId: 1, quantity: 1 },
    ],
  });

  let counter = 0;
  const handler = createCheckoutHandler({
    docClient,
    generateId: () => `order-${++counter}`,
    nowProvider: () => new Date('2026-12-03T12:00:00.000Z'),
  });

  const first = await handler(makeJwtEvent({ sub: 'user-1' }));
  const second = await handler(makeJwtEvent({ sub: 'user-2' }));

  assert.equal(JSON.parse(first.body).order.orderCode, '0001');
  assert.equal(JSON.parse(second.body).order.orderCode, '0002');
});

test('Checkout garante idempotência com a mesma Idempotency-Key sem duplicar pedidos', async () => {
  const docClient = createFakeOrderingDocClient({
    products: [{ id: 1, nome: 'Sorvete', preco: 8.5, imagem: './images/Anastasia.png' }],
    carts: [{ userId: 'user-1', productId: 1, quantity: 2 }],
  });

  let counter = 0;
  const handler = createCheckoutHandler({
    docClient,
    generateId: () => `order-${++counter}`,
  });

  const first = await handler(
    makeJwtEvent({ sub: 'user-1', headers: { 'Idempotency-Key': 'idem-abc-123' } })
  );
  assert.equal(first.statusCode, 201);
  assert.equal(JSON.parse(first.body).order.orderId, 'order-1');

  // Reenvio da mesma tentativa após carrinho já limpo retorna o mesmo pedido
  const replay = await handler(
    makeJwtEvent({ sub: 'user-1', headers: { 'idempotency-key': 'idem-abc-123' } })
  );
  assert.equal(replay.statusCode, 200);
  const replayBody = JSON.parse(replay.body);
  assert.equal(replayBody.idempotentReplay, true);
  assert.equal(replayBody.order.orderId, 'order-1');
  assert.equal(docClient.ordersMap.size, 1);
});

test('Checkout não limpa carrinho quando ocorre falha na persistência (500)', async () => {
  const dbError = new Error('Simulated DynamoDB failure');
  dbError.name = 'InternalServerError';

  const docClient = createFakeOrderingDocClient({
    products: [{ id: 1, nome: 'Sorvete', preco: 8.5, imagem: './images/Anastasia.png' }],
    carts: [{ userId: 'user-1', productId: 1, quantity: 2 }],
    failTransactionWith: dbError,
  });

  const handler = createCheckoutHandler({ docClient });
  const response = await handler(makeJwtEvent({ sub: 'user-1' }));

  assert.equal(response.statusCode, 500);
  assert.equal(docClient.ordersMap.size, 0);
  assert.equal(docClient.cartsMap.get('user-1#1').quantity, 2);
});

test('GetOrder impede usuário de visualizar pedido de outro cliente (retorna 404)', async () => {
  const docClient = createFakeOrderingDocClient({
    orders: [
      {
        orderId: 'order-user-a',
        userId: 'user-a',
        status: 'PENDING',
        totalCents: 1700,
        createdAt: '2026-12-03T12:00:00.000Z',
        updatedAt: '2026-12-03T12:00:00.000Z',
        items: [],
      },
    ],
  });

  const handler = createGetOrderHandler({ docClient });

  const ownResp = await handler(
    makeJwtEvent({ sub: 'user-a', pathParameters: { orderId: 'order-user-a' } })
  );
  assert.equal(ownResp.statusCode, 200);
  assert.equal(JSON.parse(ownResp.body).order.orderId, 'order-user-a');
  assert.equal(JSON.parse(ownResp.body).order.orderCode, '0001');

  const otherResp = await handler(
    makeJwtEvent({ sub: 'user-b', pathParameters: { orderId: 'order-user-a' } })
  );
  assert.equal(otherResp.statusCode, 404);
});

test('GetOrders lista pedidos do usuário em ordem decrescente com paginação isolada', async () => {
  const docClient = createFakeOrderingDocClient({
    orders: [
      {
        orderId: 'ord-1',
        userId: 'user-a',
        status: 'RECEIVED',
        totalCents: 850,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:01:00.000Z',
        items: [],
        statusHistory: [
          {
            previousStatus: 'PROCESSING',
            newStatus: 'RECEIVED',
            updatedAt: '2026-12-01T10:01:00.000Z',
            updatedBy: { role: 'STORE_STAFF', email: 'staff@example.com', userId: 'staff-sub' },
          },
        ],
      },
      {
        orderId: 'ord-2',
        userId: 'user-a',
        status: 'PENDING',
        totalCents: 1700,
        createdAt: '2026-12-03T10:00:00.000Z',
        updatedAt: '2026-12-03T10:00:00.000Z',
        items: [],
      },
      {
        orderId: 'ord-other',
        userId: 'user-b',
        status: 'PENDING',
        totalCents: 990,
        createdAt: '2026-12-03T11:00:00.000Z',
        updatedAt: '2026-12-03T11:00:00.000Z',
        items: [],
      },
    ],
  });

  const handler = createGetOrdersHandler({ docClient });
  const page1 = await handler(
    makeJwtEvent({ sub: 'user-a', queryStringParameters: { limit: '1' } })
  );

  assert.equal(page1.statusCode, 200);
  const body1 = JSON.parse(page1.body);
  assert.equal(body1.orders.length, 1);
  assert.equal(body1.orders[0].orderId, 'ord-2');
  assert.equal(body1.orders[0].orderCode, '0001');
  assert.ok(body1.nextToken);

  const page2 = await handler(
    makeJwtEvent({
      sub: 'user-a',
      queryStringParameters: { limit: '1', nextToken: body1.nextToken },
    })
  );
  assert.equal(page2.statusCode, 200);
  const body2 = JSON.parse(page2.body);
  assert.equal(body2.orders.length, 1);
  assert.equal(body2.orders[0].orderId, 'ord-1');
  assert.equal(body2.orders[0].orderCode, '0001');
  assert.equal(body2.orders[0].statusHistory[0].updatedBy.role, 'STORE_STAFF');
  assert.equal(body2.orders[0].statusHistory[0].updatedBy.email, undefined);
  assert.equal(body2.orders[0].statusHistory[0].updatedBy.userId, undefined);
  assert.equal(body2.nextToken, undefined);
});

