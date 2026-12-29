import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { InfraStack } from '../lib/infra-stack';

describe('InfraStack - Doce Mel E-Commerce Serverless', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new InfraStack(app, 'TestInfraStack', {
      env: { account: '123456789012', region: 'us-east-1' },
    });
    template = Template.fromStack(stack);
  });

  test('Preserva os Logical IDs dos recursos originais já implantados', () => {
    const templateJson = template.toJSON();
    const resourceKeys = Object.keys(templateJson.Resources ?? {});

    const preservedIds = [
      'ProductsTable241ADBFF',
      'CartsTableF57A4C06',
      'OrdersTable315BB997',
      'WebsiteBucket75C24D94',
      'GetProductsFunction60F0D6E5',
      'CommerceHttpApiC1D74B4D',
      'WebsiteDistribution75DCDA0B',
      'CustomerUserPool3583BD53',
      'CustomerUserPoolDoceMelWebClient404BAFF1',
      'CommerceHttpApiDoceMelJwtAuthorizerA736FD3C',
      'GetMeFunction883856F2',
    ];

    for (const logicalId of preservedIds) {
      expect(resourceKeys).toContain(logicalId);
    }
  });

  test('Configura todas as tabelas DynamoDB e índices esperados (incluindo StoreOrdersIndex)', () => {
    // ProductsTable
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'N' }],
      BillingMode: 'PAY_PER_REQUEST',
    });

    // CartsTable
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [
        { AttributeName: 'userId', KeyType: 'HASH' },
        { AttributeName: 'productId', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    });

    // OrdersTable + GSI UserOrdersIndex + GSI StoreOrdersIndex
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [{ AttributeName: 'orderId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({
          IndexName: 'UserOrdersIndex',
          KeySchema: [
            { AttributeName: 'userId', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }),
        Match.objectLike({
          IndexName: 'StoreOrdersIndex',
          KeySchema: [
            { AttributeName: 'storeId', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        }),
      ]),
    });

    // IdempotencyTable com TTL
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [{ AttributeName: 'idempotencyId', KeyType: 'HASH' }],
      TimeToLiveSpecification: {
        AttributeName: 'expiresAt',
        Enabled: true,
      },
    });

    // OutboxTable com DynamoDB Streams NEW_IMAGE e TTL
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: [{ AttributeName: 'eventId', KeyType: 'HASH' }],
      StreamSpecification: {
        StreamViewType: 'NEW_IMAGE',
      },
      TimeToLiveSpecification: {
        AttributeName: 'expiresAt',
        Enabled: true,
      },
    });
  });

  test('Configura Cognito com fluxo SRP para Amplify Auth v6 e grupo STORE_STAFF', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'doce-mel-web',
      GenerateSecret: false,
      ExplicitAuthFlows: Match.arrayWith([
        'ALLOW_USER_SRP_AUTH',
        'ALLOW_REFRESH_TOKEN_AUTH',
      ]),
    });

    template.hasResourceProperties('AWS::Cognito::UserPoolGroup', {
      GroupName: 'STORE_STAFF',
      Precedence: 1,
    });
  });

  test('Não restringe as Lambdas administrativas por e-mail individual', () => {
    const functions = template.findResources('AWS::Lambda::Function');
    const adminFunctionPrefixes = [
      'AdminGetOrdersFunction',
      'AdminGetOrderFunction',
      'AdminUpdateOrderStatusFunction',
    ];

    for (const prefix of adminFunctionPrefixes) {
      const match = Object.entries(functions).find(([logicalId]) =>
        logicalId.startsWith(prefix)
      );
      expect(match).toBeDefined();
      expect(match?.[1].Properties.Environment.Variables).not.toHaveProperty(
        'STORE_BOARD_EMAIL'
      );
    }
  });

  test('Configura funções Lambda com Node.js 24 e 256 MB de memória', () => {
    const lambdas = template.findResources('AWS::Lambda::Function', {
      Properties: {
        Runtime: 'nodejs24.x',
        MemorySize: 256,
      },
    });

    // 17 funções (GetProducts, SearchProducts, Assistant, AgentProxy, GetMe, 4 Basket,
    // 3 Ordering cliente, 3 Ordering admin, PublishOrderEvent, ProcessOrder)
    expect(Object.keys(lambdas).length).toBe(17);
  });

  test('Configura HTTP API com JWT Authorizer compatível com Access Token SRP e rotas administrativas', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: 'DoceMelCommerceApi',
      ProtocolType: 'HTTP',
    });

    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      IdentitySource: ['$request.header.Authorization'],
    });

    // Rota pública
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /api/products',
      AuthorizationType: 'NONE',
    });

    const protectedRoutes = [
      'GET /api/me',
      'GET /api/cart',
      'POST /api/cart/items',
      'PATCH /api/cart/items/{productId}',
      'DELETE /api/cart/items/{productId}',
      'POST /api/checkout',
      'GET /api/orders',
      'GET /api/orders/{orderId}',
      'GET /api/admin/orders',
      'GET /api/admin/orders/{orderId}',
      'PATCH /api/admin/orders/{orderId}/status',
    ];

    for (const routeKey of protectedRoutes) {
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
        RouteKey: routeKey,
        AuthorizationType: 'JWT',
        AuthorizationScopes: Match.absent(),
      });
    }
  });

  test('Configura EventBridge CommerceEventBus, regras OrderCreated e OrderStatusUpdated, filas SQS e DLQs', () => {
    template.hasResourceProperties('AWS::Events::EventBus', {
      Name: 'CommerceEventBus',
    });

    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'OrderProcessingDLQ',
      MessageRetentionPeriod: 1209600,
    });

    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'OrderEventDeliveryDLQ',
      MessageRetentionPeriod: 1209600,
    });

    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'OutboxPublishDLQ',
      MessageRetentionPeriod: 1209600,
    });

    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'OrderProcessingQueue',
      VisibilityTimeout: 90,
      RedrivePolicy: Match.objectLike({
        maxReceiveCount: 3,
      }),
    });

    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'OrderCreatedToProcessingQueue',
      EventPattern: {
        source: ['doce-mel.orders'],
        'detail-type': ['OrderCreated'],
      },
      Targets: Match.arrayWith([
        Match.objectLike({
          DeadLetterConfig: Match.objectLike({
            Arn: Match.anyValue(),
          }),
          RetryPolicy: Match.objectLike({
            MaximumRetryAttempts: 3,
          }),
        }),
      ]),
    });

    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'OrderStatusUpdatedToAuditLog',
      EventPattern: {
        source: ['doce-mel.orders'],
        'detail-type': ['OrderStatusUpdated'],
      },
    });

    // EventSourceMappings com ReportBatchItemFailures habilitado
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
    });
  });

  test('Mantém S3 privado, OAC no CloudFront e /api/* sem cache', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });

    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);

    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        DefaultRootObject: 'index.html',
        DefaultCacheBehavior: Match.objectLike({
          ViewerProtocolPolicy: 'redirect-to-https',
        }),
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({
            PathPattern: '/api/*',
            ViewerProtocolPolicy: 'redirect-to-https',
            // Managed CachingDisabled policy ID
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
          }),
        ]),
      },
    });
  });

  test('Retém recursos persistentes quando a stack é removida ou substituída', () => {
    type SynthResource = {
      Type: string;
      DeletionPolicy?: string;
      UpdateReplacePolicy?: string;
      Properties?: Record<string, unknown>;
    };
    const resources = (template.toJSON().Resources ?? {}) as Record<string, SynthResource>;
    const retainedTypes = new Set([
      'AWS::DynamoDB::Table',
      'AWS::Cognito::UserPool',
      'AWS::Cognito::UserPoolClient',
      'AWS::Cognito::UserPoolGroup',
      'AWS::S3::Bucket',
      'AWS::SQS::Queue',
      'AWS::Logs::LogGroup',
    ]);

    for (const resource of Object.values(resources)) {
      if (!retainedTypes.has(resource.Type)) continue;
      expect(resource.DeletionPolicy).toBe('Retain');
      expect(resource.UpdateReplacePolicy).toBe('Retain');
    }

    const bucketDeployments = Object.values(resources).filter(
      (resource) => resource.Type === 'Custom::CDKBucketDeployment'
    );
    expect(bucketDeployments.length).toBeGreaterThan(0);
    expect(bucketDeployments[0]?.Properties?.RetainOnDelete).toBe(true);
  });

  test('Configura alarmes CloudWatch para Lambdas críticas e DLQs', () => {
    template.resourceCountIs('AWS::CloudWatch::Alarm', 6);
  });
});
