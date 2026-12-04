const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} = require('@aws-sdk/lib-dynamodb');

const { handler: getMeHandler } = require('../auth/get-me/index');
const { createHandler: createGetCartHandler } = require('../basket/get-cart/index');
const { createHandler: createCheckoutHandler } = require('../ordering/checkout/index');
const { createHandler: createAdminGetOrdersHandler } = require('../ordering/admin-get-orders/index');
const { createHandler: createAdminGetOrderHandler } = require('../ordering/admin-get-order/index');
const { createHandler: createAdminUpdateStatusHandler } = require('../ordering/admin-update-status/index');
const { createHandler: createProcessOrderHandler } = require('../workers/process-order/index');

function makeAuthEvent({
  sub = 'user-1',
  tokenUse = 'access',
  iss = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_test',
  clientId = 'client-123',
  username = 'frfs2@discente.ifpe.edu.br',
  email,
  groups,
  body,
  pathParameters,
  queryStringParameters,
} = {}) {
  const claims = {
    sub,
    token_use: tokenUse,
    iss,
    client_id: clientId,
    username,
  };
  if (email !== undefined) {
    claims.email = email;
  }
  if (groups !== undefined) {
    claims['cognito:groups'] = groups;
  }

  return {
    requestContext: sub
      ? {
          authorizer: {
            jwt: { claims },
          },
        }
      : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    pathParameters,
    queryStringParameters,
  };
}

function createFakeAdminDocClient({ orders = [], outbox = [] } = {}) {
  const ordersMap = new Map(orders.map((o) => [o.orderId, { ...o }]));
  const outboxMap = new Map(outbox.map((e) => [e.eventId, { ...e }]));
  const counters = new Map();

  return {
    ordersMap,
    outboxMap,
    async send(command) {
      if (command instanceof GetCommand) {
        if (command.input.TableName === process.env.ORDERS_TABLE) {
          return { Item: ordersMap.get(command.input.Key.orderId) };
        }
        return { Item: undefined };
      }

      if (command instanceof QueryCommand) {
        assert.equal(command.input.IndexName, 'StoreOrdersIndex');
        const storeId = command.input.ExpressionAttributeValues[':storeId'];
        const statusFilter = command.input.ExpressionAttributeValues[':statusFilter'];

        let items = [...ordersMap.values()]
          .filter((o) => (o.storeId || 'DOCE_MEL') === storeId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

        if (statusFilter) {
          items = items.filter((o) => o.status === statusFilter);
        }

        let startIndex = 0;
        if (command.input.ExclusiveStartKey) {
          const idx = items.findIndex(
            (o) => o.orderId === command.input.ExclusiveStartKey.orderId
          );
          startIndex = idx >= 0 ? idx + 1 : items.length;
        }

        const limit = command.input.Limit || items.length || 20;
        const page = items.slice(startIndex, startIndex + limit);
        const hasMore = startIndex + limit < items.length;
        const last = page[page.length - 1];

        return {
          Items: page,
          LastEvaluatedKey:
            hasMore && last
              ? {
                  storeId: last.storeId || storeId,
                  orderId: last.orderId,
                  createdAt: last.createdAt,
                }
              : undefined,
        };
      }

      if (command instanceof UpdateCommand) {
        if (command.input.TableName === process.env.ORDER_CODE_COUNTERS_TABLE) {
          const date = command.input.Key.date;
          const next = (counters.get(date) || 0) + 1;
          counters.set(date, next);
          return { Attributes: { sequence: next } };
        }

        if (command.input.TableName === process.env.ORDERS_TABLE) {
          const orderId = command.input.Key.orderId;
          const existing = ordersMap.get(orderId);
          if (!existing) {
            const err = new Error('ConditionalCheckFailedException');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }
          const vals = command.input.ExpressionAttributeValues;
          if (vals[':fromStatus'] && existing.status !== vals[':fromStatus']) {
            const err = new Error('ConditionalCheckFailedException');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }
          const updated = {
            ...existing,
            status: vals[':toStatus'] || vals[':nextStatus'] || existing.status,
            updatedAt: vals[':now'] || existing.updatedAt,
            storeId: existing.storeId || vals[':storeId'],
          };
          ordersMap.set(orderId, updated);
          return { Attributes: updated };
        }
      }

      if (command instanceof TransactWriteCommand) {
        for (const op of command.input.TransactItems) {
          if (op.Update && op.Update.TableName === process.env.ORDERS_TABLE) {
            const orderId = op.Update.Key.orderId;
            const existing = ordersMap.get(orderId);
            const vals = op.Update.ExpressionAttributeValues;
            if (!existing || existing.status !== vals[':expectedStatus']) {
              const err = new Error('TransactionCanceledException');
              err.name = 'TransactionCanceledException';
              throw err;
            }
            const nextHistory = [
              ...(existing.statusHistory || []),
              ...(vals[':historyEntries'] || []),
            ];
            ordersMap.set(orderId, {
              ...existing,
              status: vals[':nextStatus'],
              updatedAt: vals[':now'],
              updatedBy: vals[':updatedBy'],
              storeId: existing.storeId || vals[':storeId'],
              statusHistory: nextHistory,
            });
          }

          if (op.Put && op.Put.TableName === process.env.OUTBOX_TABLE) {
            outboxMap.set(op.Put.Item.eventId, op.Put.Item);
          }
        }
        return {};
      }

      throw new Error(`Comando não simulado: ${command?.constructor?.name}`);
    },
  };
}

test.beforeEach(() => {
  process.env.COGNITO_ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_test';
  process.env.COGNITO_CLIENT_ID = 'client-123';
  process.env.ORDERS_TABLE = 'OrdersTableTest';
  process.env.ORDER_CODE_COUNTERS_TABLE = 'CountersTableTest';
  process.env.OUTBOX_TABLE = 'OutboxTableTest';
  process.env.CARTS_TABLE = 'CartsTableTest';
  process.env.STORE_ID = 'DOCE_MEL';
});

test('Rejeita ID Token (token_use = "id"), issuer inválido e client_id inválido com 401', async () => {
  const docClient = createFakeAdminDocClient();
  const getCart = createGetCartHandler({ docClient });
  const adminGetOrders = createAdminGetOrdersHandler({ docClient });

  const idTokenRes1 = await getMeHandler(makeAuthEvent({ tokenUse: 'id' }));
  assert.equal(idTokenRes1.statusCode, 401);

  const idTokenRes2 = await getCart(makeAuthEvent({ tokenUse: 'id' }));
  assert.equal(idTokenRes2.statusCode, 401);

  const idTokenRes3 = await adminGetOrders(
    makeAuthEvent({ tokenUse: 'id', groups: ['STORE_STAFF'] })
  );
  assert.equal(idTokenRes3.statusCode, 401);

  const badIssuer = await adminGetOrders(
    makeAuthEvent({ iss: 'https://evil.example.com', groups: ['STORE_STAFF'] })
  );
  assert.equal(badIssuer.statusCode, 401);

  const badClient = await adminGetOrders(
    makeAuthEvent({ clientId: 'other-client', groups: ['STORE_STAFF'] })
  );
  assert.equal(badClient.statusCode, 401);
});

test('Exige STORE_STAFF nas rotas admin e permite qualquer membro do grupo', async () => {
  const docClient = createFakeAdminDocClient({
    orders: [
      {
        orderId: 'ord-1',
        orderCode: '0001',
        storeId: 'DOCE_MEL',
        userId: 'client-1',
        status: 'RECEIVED',
        totalCents: 1500,
        createdAt: '2026-12-03T12:00:00.000Z',
        updatedAt: '2026-12-03T12:01:00.000Z',
        items: [],
      },
    ],
  });

  const adminGetOrders = createAdminGetOrdersHandler({ docClient });
  const adminGetOrder = createAdminGetOrderHandler({ docClient });
  const adminUpdateStatus = createAdminUpdateStatusHandler({ docClient });

  assert.equal((await adminGetOrders(makeAuthEvent({ sub: null }))).statusCode, 401);
  assert.equal(
    (await adminGetOrder(makeAuthEvent({ sub: null, pathParameters: { orderId: 'ord-1' } }))).statusCode,
    401
  );
  assert.equal(
    (
      await adminUpdateStatus(
        makeAuthEvent({
          sub: null,
          pathParameters: { orderId: 'ord-1' },
          body: { status: 'PREPARING' },
        })
      )
    ).statusCode,
    401
  );

  // Cliente autenticado sem grupo STORE_STAFF -> 403
  assert.equal(
    (await adminGetOrders(makeAuthEvent({ sub: 'client-1', groups: [] }))).statusCode,
    403
  );
  assert.equal(
    (
      await adminGetOrder(
        makeAuthEvent({
          sub: 'client-1',
          groups: ['CLIENT'],
          pathParameters: { orderId: 'ord-1' },
        })
      )
    ).statusCode,
    403
  );
  assert.equal(
    (
      await adminUpdateStatus(
        makeAuthEvent({
          sub: 'client-1',
          pathParameters: { orderId: 'ord-1' },
          body: { status: 'PREPARING' },
        })
      )
    ).statusCode,
    403
  );

  const otherStaff = makeAuthEvent({
    sub: 'staff-other',
    username: 'cognito-random-id',
    email: 'outro@docemel.com',
    groups: ['STORE_STAFF'],
  });
  assert.equal((await adminGetOrders(otherStaff)).statusCode, 200);
  assert.equal(
    (
      await adminGetOrder({
        ...otherStaff,
        pathParameters: { orderId: 'ord-1' },
      })
    ).statusCode,
    200
  );
  assert.equal(
    (
      await adminUpdateStatus({
        ...otherStaff,
        pathParameters: { orderId: 'ord-1' },
        body: JSON.stringify({ status: 'PREPARING' }),
      })
    ).statusCode,
    200
  );
});

test('Operador STORE_STAFF lista pedidos com StoreOrdersIndex, filtro, paginação e resumo real (aceitando formato "[STORE_STAFF]" do API GW)', async () => {
  const now = new Date('2026-12-03T15:00:00.000Z');
  const docClient = createFakeAdminDocClient({
    orders: [
      {
        orderId: 'ord-1',
        orderCode: '0001',
        storeId: 'DOCE_MEL',
        userId: 'cust-1',
        customerName: 'Maria Silva',
        customerEmail: 'maria@exemplo.com',
        status: 'RECEIVED',
        totalCents: 1700,
        createdAt: '2026-12-03T12:00:00.000Z',
        updatedAt: '2026-12-03T12:01:00.000Z',
        items: [{ productId: 1, nome: 'Sorvete', unitPriceCents: 850, quantity: 2, lineTotalCents: 1700 }],
      },
      {
        orderId: 'ord-2',
        orderCode: '0002',
        storeId: 'DOCE_MEL',
        userId: 'cust-2',
        customerName: 'João Pedro',
        status: 'PREPARING',
        totalCents: 2490,
        createdAt: '2026-12-03T13:00:00.000Z',
        updatedAt: '2026-12-03T13:05:00.000Z',
        items: [{ productId: 8, nome: 'Brownie com Sorvete', unitPriceCents: 2490, quantity: 1, lineTotalCents: 2490 }],
      },
      {
        orderId: 'ord-3',
        orderCode: '0003',
        storeId: 'DOCE_MEL',
        userId: 'cust-3',
        status: 'DELIVERED',
        totalCents: 1290,
        createdAt: '2026-12-03T14:00:00.000Z',
        updatedAt: '2026-12-03T14:20:00.000Z',
        items: [],
      },
      {
        orderId: 'ord-other-store',
        orderCode: '0099',
        storeId: 'OUTRA_LOJA',
        userId: 'cust-9',
        status: 'RECEIVED',
        totalCents: 9999,
        createdAt: '2026-12-03T14:30:00.000Z',
        updatedAt: '2026-12-03T14:30:00.000Z',
        items: [],
      },
    ],
  });

  const handler = createAdminGetOrdersHandler({ docClient, nowProvider: () => now });

  // Mesmo se o frontend tentar injetar storeId=OUTRA_LOJA, o backend ignora e usa DOCE_MEL
  const page1Res = await handler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: '[STORE_STAFF]',
      queryStringParameters: { limit: '2', storeId: 'OUTRA_LOJA' },
    })
  );

  assert.equal(page1Res.statusCode, 200);
  const page1Body = JSON.parse(page1Res.body);
  assert.equal(page1Body.orders.length, 2);
  assert.equal(page1Body.orders[0].orderId, 'ord-3');
  assert.equal(page1Body.orders[1].orderId, 'ord-2');
  assert.ok(page1Body.nextToken);
  assert.equal(page1Body.summary.totalOrders, 3);
  assert.equal(page1Body.summary.newOrders, 1);
  assert.equal(page1Body.summary.preparingOrders, 1);
  assert.equal(page1Body.summary.completedOrders, 1);
  assert.equal(page1Body.summary.todayDeliveredCents, 1290);

  // Segunda página
  const page2Res = await handler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      queryStringParameters: { limit: '2', nextToken: page1Body.nextToken },
    })
  );
  assert.equal(page2Res.statusCode, 200);
  const page2Body = JSON.parse(page2Res.body);
  assert.equal(page2Body.orders.length, 1);
  assert.equal(page2Body.orders[0].orderId, 'ord-1');
  assert.equal(page2Body.orders[0].customer, undefined);

  const detailRes = await createAdminGetOrderHandler({ docClient })(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      pathParameters: { orderId: 'ord-1' },
    })
  );
  assert.equal(detailRes.statusCode, 200);
  assert.equal(JSON.parse(detailRes.body).order.customer.name, 'Maria Silva');

  // Filtro por status PREPARING
  const filteredRes = await handler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      queryStringParameters: { status: 'PREPARING' },
    })
  );
  assert.equal(filteredRes.statusCode, 200);
  const filteredBody = JSON.parse(filteredRes.body);
  assert.equal(filteredBody.orders.length, 1);
  assert.equal(filteredBody.orders[0].orderId, 'ord-2');

  // Filtro inválido -> 400
  const invalidFilterRes = await handler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      queryStringParameters: { status: 'PAID' },
    })
  );
  assert.equal(invalidFilterRes.statusCode, 400);
});

test('PATCH /api/admin/orders/{orderId}/status valida transições, grava histórico + Outbox e rejeita inválidas (400)', async () => {
  const docClient = createFakeAdminDocClient({
    orders: [
      {
        orderId: 'ord-flow-1',
        orderCode: '0005',
        storeId: 'DOCE_MEL',
        userId: 'cust-1',
        customerName: 'Ana Paula',
        customerEmail: 'ana@exemplo.com',
        status: 'RECEIVED',
        totalCents: 1290,
        createdAt: '2026-12-03T12:00:00.000Z',
        updatedAt: '2026-12-03T12:01:00.000Z',
        items: [],
        statusHistory: [],
      },
    ],
  });

  const cognitoClient = {
    async send() {
      return {
        UserAttributes: [{ Name: 'email', Value: 'atendente@docemel.com' }],
      };
    },
  };

  const updateHandler = createAdminUpdateStatusHandler({
    docClient,
    cognitoClient,
    generateId: () => 'evt-1',
    nowProvider: () => new Date('2026-12-03T12:10:00.000Z'),
  });
  process.env.USER_POOL_ID = 'us-east-1_test';

  // Transição inválida: RECEIVED -> DELIVERED (pula PREPARING e READY) => 400
  const invalidJump = await updateHandler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      pathParameters: { orderId: 'ord-flow-1' },
      body: { status: 'DELIVERED' },
    })
  );
  assert.equal(invalidJump.statusCode, 400);

  // Transição válida: RECEIVED -> PREPARING => 200 + Outbox
  const step1 = await updateHandler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      pathParameters: { orderId: 'ord-flow-1' },
      body: { status: 'PREPARING' },
    })
  );
  assert.equal(step1.statusCode, 200);
  const step1Body = JSON.parse(step1.body);
  assert.equal(step1Body.order.status, 'PREPARING');
  assert.equal(step1Body.order.statusHistory.length, 1);
  assert.equal(step1Body.order.statusHistory[0].previousStatus, 'RECEIVED');
  assert.equal(step1Body.order.statusHistory[0].newStatus, 'PREPARING');
  assert.equal(step1Body.order.statusHistory[0].updatedBy.email, 'atendente@docemel.com');
  assert.equal(docClient.outboxMap.size, 1);

  const outboxEvt = [...docClient.outboxMap.values()][0];
  assert.equal(outboxEvt.detailType, 'OrderStatusUpdated');
  assert.equal(outboxEvt.detail.newStatus, 'PREPARING');

  // Pedido inexistente => 404
  const notFound = await updateHandler(
    makeAuthEvent({
      sub: 'staff-1',
      groups: ['STORE_STAFF'],
      pathParameters: { orderId: 'ord-nao-existe' },
      body: { status: 'PREPARING' },
    })
  );
  assert.equal(notFound.statusCode, 404);
});

test('ProcessOrder ignora idempotentemente pedidos já avançados (PREPARING/DELIVERED/CANCELLED)', async () => {
  const docClient = createFakeAdminDocClient({
    orders: [
      {
        orderId: 'ord-prep',
        storeId: 'DOCE_MEL',
        status: 'PREPARING',
      },
    ],
  });

  const processHandler = createProcessOrderHandler({ docClient });
  const result = await processHandler({
    Records: [
      {
        messageId: 'msg-prep-1',
        body: JSON.stringify({ detail: { orderId: 'ord-prep' } }),
      },
    ],
  });

  assert.deepEqual(result, { batchItemFailures: [] });
  assert.equal(docClient.ordersMap.get('ord-prep').status, 'PREPARING');
});

test('GetMe valida Access Token, retorna grupos e isStaff e rejeita ID Token', async () => {
  const resStaff = await getMeHandler(
    makeAuthEvent({
      sub: 'staff-42',
      groups: '[STORE_STAFF]',
    })
  );
  assert.equal(resStaff.statusCode, 200);
  const body = JSON.parse(resStaff.body);
  assert.equal(body.id, 'staff-42');
  assert.deepEqual(body.groups, ['STORE_STAFF']);
  assert.equal(body.isStaff, true);
});
