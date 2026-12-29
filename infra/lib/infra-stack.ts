import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { ApiGatewayResources } from './api-gateway';
import { BasketService } from './basket-service';
import { CognitoAuthResources } from './cognito-auth';
import { DatabaseResources } from './database';
import { FrontendHostingResources } from './frontend-hosting';
import { LambdaFactory } from './lambda-factory';
import { MessagingResources } from './messaging';
import { MonitoringResources } from './monitoring';
import { OrderingService } from './ordering-service';

/**
 * Stack principal da loja serverless Doce Mel.
 * Orquestra os módulos orientados a objetos preservando os IDs lógicos existentes.
 */
export class InfraStack extends cdk.Stack {
  public readonly database: DatabaseResources;
  public readonly apiGateway: ApiGatewayResources;
  public readonly frontend: FrontendHostingResources;
  public readonly auth: CognitoAuthResources;
  public readonly basketService: BasketService;
  public readonly orderingService: OrderingService;
  public readonly messaging: MessagingResources;
  public readonly monitoring: MonitoringResources;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const lambdaFactory = new LambdaFactory(this);

    // 1. Camada de Dados (DynamoDB)
    this.database = new DatabaseResources(this);

    // 2. API Gateway HTTP API
    this.apiGateway = new ApiGatewayResources(this);

    // 3. Catálogo público de produtos
    const getProductsFunction = lambdaFactory.createNodeFunction({
      id: 'GetProductsFunction',
      backendEntry: 'products/get-products/index.js',
      environment: {
        PRODUCTS_TABLE: this.database.productsTable.tableName,
      },
    });
    this.database.productsTable.grantReadData(getProductsFunction);

    this.apiGateway.addPublicRoute({
      path: '/api/products',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'GetProductsIntegration',
      handler: getProductsFunction,
    });

    const vectorIndexBucket = new s3.Bucket(this, 'VectorIndexBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const searchFunction = lambdaFactory.createNodeFunction({
      id: 'SearchProductsFunction',
      backendEntry: 'search/index.js',
      environment: {
        PRODUCTS_TABLE: this.database.productsTable.tableName,
        VECTOR_INDEX_BUCKET: vectorIndexBucket.bucketName,
        VECTOR_INDEX_KEY: 'semantic-index/catalog-vectors.json',
      },
    });
    this.database.productsTable.grantReadData(searchFunction);
    vectorIndexBucket.grantRead(searchFunction);
    searchFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [
        `arn:${this.partition}:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`,
      ],
    }));

    this.apiGateway.addPublicRoute({
      path: '/api/search',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'SearchProductsIntegration',
      handler: searchFunction,
    });

    const assistantFunction = lambdaFactory.createNodeFunction({
      id: 'AssistantFunction',
      backendEntry: 'assistant/index.js',
      environment: {
        VECTOR_INDEX_BUCKET: vectorIndexBucket.bucketName,
        VECTOR_INDEX_KEY: 'semantic-index/catalog-vectors.json',
      },
    });
    vectorIndexBucket.grantRead(assistantFunction);
    assistantFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [
        `arn:${this.partition}:bedrock:${this.region}::foundation-model/amazon.titan-embed-text-v2:0`,
        `arn:${this.partition}:bedrock:${this.region}::foundation-model/amazon.nova-lite-v1:0`,
        `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/us.amazon.nova-lite-v1:0`,
      ],
    }));

    const agentProxyFunction = lambdaFactory.createNodeFunction({
      id: 'AgentProxyFunction',
      backendEntry: 'agent-proxy/index.js',
      timeout: cdk.Duration.seconds(60),
      environment: {
        AGENT_RUNTIME_ARN: process.env.AGENT_RUNTIME_ARN ?? '',
      },
    });
    if (process.env.AGENT_RUNTIME_ARN) {
      agentProxyFunction.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: [process.env.AGENT_RUNTIME_ARN],
      }));
    }
    this.apiGateway.addPublicRoute({
      path: '/api/agent',
      methods: [apigateway.HttpMethod.POST],
      integrationId: 'AgentIntegration',
      handler: agentProxyFunction,
    });

    this.apiGateway.addPublicRoute({
      path: '/api/assistant',
      methods: [apigateway.HttpMethod.POST],
      integrationId: 'AssistantIntegration',
      handler: assistantFunction,
    });

    // 4. Hospedagem estática S3 privada + CloudFront OAC (/ e /api/*)
    this.frontend = new FrontendHostingResources(this, {
      httpApi: this.apiGateway.httpApi,
    });

    // 5. Autenticação Cognito (User Pool + SRP para Amplify Auth v6 + Grupo STORE_STAFF + JWT Authorizer)
    this.auth = new CognitoAuthResources(this, {
      distributionDomainName: this.frontend.distribution.distributionDomainName,
      account: this.account,
      region: this.region,
    });

    const authEnvironment = this.auth.lambdaAuthEnvironment;

    // 6. Rota protegida de identidade (/api/me)
    const getMeFunction = lambdaFactory.createNodeFunction({
      id: 'GetMeFunction',
      backendEntry: 'auth/get-me/index.js',
      environment: authEnvironment,
    });

    this.apiGateway.addProtectedRoute({
      path: '/api/me',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'GetMeIntegration',
      handler: getMeFunction,
      authorizer: this.auth.jwtAuthorizer,
    });

    // 7. Microsserviço Basket (Carrinho persistente no DynamoDB)
    this.basketService = new BasketService({
      lambdaFactory,
      database: this.database,
      apiGateway: this.apiGateway,
      authorizer: this.auth.jwtAuthorizer,
      authEnvironment,
    });

    // 8. Microsserviço Ordering (Checkout com Outbox + consulta de pedidos + APIs administrativas)
    this.orderingService = new OrderingService({
      lambdaFactory,
      database: this.database,
      apiGateway: this.apiGateway,
      authorizer: this.auth.jwtAuthorizer,
      authEnvironment,
      userPool: this.auth.userPool,
      outboxTable: this.database.outboxTable,
    });

    // 9. Mensageria orientada a eventos (Outbox Stream -> EventBridge -> SQS -> ProcessOrder)
    this.messaging = new MessagingResources(this, {
      lambdaFactory,
      database: this.database,
    });

    // 10. Monitoramento e Alarmes CloudWatch
    this.monitoring = new MonitoringResources(this, {
      monitoredFunctions: [
        {
          id: 'CheckoutFunction',
          fn: this.orderingService.checkoutFunction,
          description: 'Alerta de erros na Lambda de checkout',
        },
        {
          id: 'PublishOrderEventFunction',
          fn: this.messaging.publishOrderEventFunction,
          description: 'Alerta de falha ao publicar evento Outbox no EventBridge',
        },
        {
          id: 'ProcessOrderFunction',
          fn: this.messaging.processOrderFunction,
          description: 'Alerta de erros no processamento assíncrono de pedidos via SQS',
        },
      ],
      deadLetterQueues: [
        {
          id: 'OrderProcessingDLQ',
          queue: this.messaging.orderProcessingDlq,
          description: 'Mensagens não processadas enviadas para OrderProcessingDLQ',
        },
        {
          id: 'OrderEventDeliveryDLQ',
          queue: this.messaging.eventDeliveryDlq,
          description: 'Falhas de entrega do EventBridge para OrderProcessingQueue',
        },
        {
          id: 'OutboxPublishDLQ',
          queue: this.messaging.outboxPublishDlq,
          description: 'Falhas permanentes no stream Outbox -> EventBridge',
        },
      ],
    });

    // 11. Outputs da Stack
    this.frontend.registerOutputs();
    this.database.registerOutputs();
    this.auth.registerOutputs();
    this.messaging.registerOutputs();
  }
}
