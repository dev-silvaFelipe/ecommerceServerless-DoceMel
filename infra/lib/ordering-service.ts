import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import { ApiGatewayResources } from './api-gateway';
import { DatabaseResources } from './database';
import { LambdaFactory } from './lambda-factory';

export interface OrderingServiceProps {
  lambdaFactory: LambdaFactory;
  database: DatabaseResources;
  apiGateway: ApiGatewayResources;
  authorizer: HttpJwtAuthorizer;
  authEnvironment: Record<string, string>;
  userPool: cognito.IUserPool;
  outboxTable?: dynamodb.Table;
}

/**
 * Agrupa as funções Lambda, permissões IAM de menor privilégio e rotas HTTP
 * do microsserviço de Pedidos (Ordering) — cliente e administrativo.
 */
export class OrderingService {
  public static readonly STORE_ID = 'DOCE_MEL';

  public readonly checkoutFunction: nodejs.NodejsFunction;
  public readonly getOrdersFunction: nodejs.NodejsFunction;
  public readonly getOrderFunction: nodejs.NodejsFunction;
  public readonly adminGetOrdersFunction: nodejs.NodejsFunction;
  public readonly adminGetOrderFunction: nodejs.NodejsFunction;
  public readonly adminUpdateOrderStatusFunction: nodejs.NodejsFunction;

  constructor(props: OrderingServiceProps) {
    const {
      lambdaFactory,
      database,
      apiGateway,
      authorizer,
      authEnvironment,
      userPool,
      outboxTable,
    } = props;

    const checkoutEnvironment: Record<string, string> = {
      ...authEnvironment,
      STORE_ID: OrderingService.STORE_ID,
      USER_POOL_ID: userPool.userPoolId,
      CARTS_TABLE: database.cartsTable.tableName,
      PRODUCTS_TABLE: database.productsTable.tableName,
      ORDERS_TABLE: database.ordersTable.tableName,
      ORDER_CODE_COUNTERS_TABLE: database.orderCodeCountersTable.tableName,
      IDEMPOTENCY_TABLE: database.idempotencyTable.tableName,
    };

    if (outboxTable) {
      checkoutEnvironment.OUTBOX_TABLE = outboxTable.tableName;
    }

    // 1. POST /api/checkout -> transação entre Carts, Orders, Idempotency (e Outbox)
    this.checkoutFunction = lambdaFactory.createNodeFunction({
      id: 'CheckoutFunction',
      backendEntry: 'ordering/checkout/index.js',
      timeout: cdk.Duration.seconds(15),
      environment: checkoutEnvironment,
    });

    database.productsTable.grantReadData(this.checkoutFunction);
    database.cartsTable.grantReadWriteData(this.checkoutFunction);
    database.ordersTable.grantReadWriteData(this.checkoutFunction);
    database.orderCodeCountersTable.grantReadWriteData(this.checkoutFunction);
    database.idempotencyTable.grantReadWriteData(this.checkoutFunction);
    if (outboxTable) {
      outboxTable.grantWriteData(this.checkoutFunction);
    }

    // Menor privilégio para consultar nome e e-mail oficiais do cliente no Cognito
    this.checkoutFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminGetUser'],
        resources: [userPool.userPoolArn],
      })
    );

    apiGateway.addProtectedRoute({
      path: '/api/checkout',
      methods: [apigateway.HttpMethod.POST],
      integrationId: 'CheckoutIntegration',
      handler: this.checkoutFunction,
      authorizer,
    });

    // 2. GET /api/orders -> Query no GSI UserOrdersIndex da tabela Orders
    this.getOrdersFunction = lambdaFactory.createNodeFunction({
      id: 'GetOrdersFunction',
      backendEntry: 'ordering/get-orders/index.js',
      environment: {
        ...authEnvironment,
        ORDERS_TABLE: database.ordersTable.tableName,
        ORDER_CODE_COUNTERS_TABLE: database.orderCodeCountersTable.tableName,
      },
    });
    database.ordersTable.grantReadWriteData(this.getOrdersFunction);
    database.orderCodeCountersTable.grantReadWriteData(this.getOrdersFunction);

    apiGateway.addProtectedRoute({
      path: '/api/orders',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'GetOrdersIntegration',
      handler: this.getOrdersFunction,
      authorizer,
    });

    // 3. GET /api/orders/{orderId} -> GetItem na tabela Orders com checagem de dono
    this.getOrderFunction = lambdaFactory.createNodeFunction({
      id: 'GetOrderFunction',
      backendEntry: 'ordering/get-order/index.js',
      environment: {
        ...authEnvironment,
        ORDERS_TABLE: database.ordersTable.tableName,
        ORDER_CODE_COUNTERS_TABLE: database.orderCodeCountersTable.tableName,
      },
    });
    database.ordersTable.grantReadWriteData(this.getOrderFunction);
    database.orderCodeCountersTable.grantReadWriteData(this.getOrderFunction);

    apiGateway.addProtectedRoute({
      path: '/api/orders/{orderId}',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'GetOrderIntegration',
      handler: this.getOrderFunction,
      authorizer,
    });

    // 4. GET /api/admin/orders -> Query paginada (grupo STORE_STAFF)
    this.adminGetOrdersFunction = lambdaFactory.createNodeFunction({
      id: 'AdminGetOrdersFunction',
      backendEntry: 'ordering/admin-get-orders/index.js',
      environment: {
        ...authEnvironment,
        STORE_ID: OrderingService.STORE_ID,
        ORDERS_TABLE: database.ordersTable.tableName,
        ORDER_CODE_COUNTERS_TABLE: database.orderCodeCountersTable.tableName,
      },
    });
    database.ordersTable.grantReadWriteData(this.adminGetOrdersFunction);
    database.orderCodeCountersTable.grantReadWriteData(this.adminGetOrdersFunction);

    apiGateway.addProtectedRoute({
      path: '/api/admin/orders',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'AdminGetOrdersIntegration',
      handler: this.adminGetOrdersFunction,
      authorizer,
    });

    // 5. GET /api/admin/orders/{orderId} -> Detalhes administrativos (grupo STORE_STAFF)
    this.adminGetOrderFunction = lambdaFactory.createNodeFunction({
      id: 'AdminGetOrderFunction',
      backendEntry: 'ordering/admin-get-order/index.js',
      environment: {
        ...authEnvironment,
        STORE_ID: OrderingService.STORE_ID,
        ORDERS_TABLE: database.ordersTable.tableName,
        ORDER_CODE_COUNTERS_TABLE: database.orderCodeCountersTable.tableName,
      },
    });
    database.ordersTable.grantReadWriteData(this.adminGetOrderFunction);
    database.orderCodeCountersTable.grantReadWriteData(this.adminGetOrderFunction);

    apiGateway.addProtectedRoute({
      path: '/api/admin/orders/{orderId}',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'AdminGetOrderIntegration',
      handler: this.adminGetOrderFunction,
      authorizer,
    });

    // 6. PATCH /api/admin/orders/{orderId}/status -> Atualização validada (grupo STORE_STAFF)
    const adminUpdateEnv: Record<string, string> = {
      ...authEnvironment,
      STORE_ID: OrderingService.STORE_ID,
      USER_POOL_ID: userPool.userPoolId,
      ORDERS_TABLE: database.ordersTable.tableName,
      ORDER_CODE_COUNTERS_TABLE: database.orderCodeCountersTable.tableName,
    };

    if (outboxTable) {
      adminUpdateEnv.OUTBOX_TABLE = outboxTable.tableName;
    }

    this.adminUpdateOrderStatusFunction = lambdaFactory.createNodeFunction({
      id: 'AdminUpdateOrderStatusFunction',
      backendEntry: 'ordering/admin-update-status/index.js',
      environment: adminUpdateEnv,
    });
    database.ordersTable.grantReadWriteData(this.adminUpdateOrderStatusFunction);
    database.orderCodeCountersTable.grantReadWriteData(this.adminUpdateOrderStatusFunction);
    if (outboxTable) {
      outboxTable.grantWriteData(this.adminUpdateOrderStatusFunction);
    }
    this.adminUpdateOrderStatusFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminGetUser'],
        resources: [userPool.userPoolArn],
      })
    );

    apiGateway.addProtectedRoute({
      path: '/api/admin/orders/{orderId}/status',
      methods: [apigateway.HttpMethod.PATCH],
      integrationId: 'AdminUpdateOrderStatusIntegration',
      handler: this.adminUpdateOrderStatusFunction,
      authorizer,
    });
  }
}
