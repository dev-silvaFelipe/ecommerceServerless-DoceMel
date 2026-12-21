import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

export interface PublicRouteConfig {
  path: string;
  methods: apigateway.HttpMethod[];
  integrationId: string;
  handler: lambda.IFunction;
}

export interface ProtectedRouteConfig extends PublicRouteConfig {
  authorizer: HttpJwtAuthorizer;
  /** Escopos OAuth opcionais. Para tokens SRP do Amplify Auth, manter omitido. */
  scopes?: string[];
}

/**
 * Gerencia o API Gateway HTTP API e o registro padronizado de rotas públicas e protegidas.
 */
export class ApiGatewayResources {
  public readonly httpApi: apigateway.HttpApi;

  constructor(scope: Construct) {
    this.httpApi = new apigateway.HttpApi(scope, 'CommerceHttpApi', {
      apiName: 'DoceMelCommerceApi',
    });

    const defaultStage = this.httpApi.defaultStage?.node.defaultChild;
    if (defaultStage instanceof apigateway.CfnStage) {
      defaultStage.defaultRouteSettings = {
        throttlingBurstLimit: 40,
        throttlingRateLimit: 20,
      };
    }
  }

  /**
   * Adiciona uma rota pública sem autorizador JWT.
   */
  public addPublicRoute(config: PublicRouteConfig): void {
    this.httpApi.addRoutes({
      path: config.path,
      methods: config.methods,
      integration: new HttpLambdaIntegration(config.integrationId, config.handler),
    });
  }

  /**
   * Adiciona uma rota protegida pelo JWT Authorizer do Cognito.
   */
  public addProtectedRoute(config: ProtectedRouteConfig): void {
    this.httpApi.addRoutes({
      path: config.path,
      methods: config.methods,
      integration: new HttpLambdaIntegration(config.integrationId, config.handler),
      authorizer: config.authorizer,
      ...(config.scopes && config.scopes.length > 0
        ? { authorizationScopes: config.scopes }
        : {}),
    });
  }
}
