import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import { ApiGatewayResources } from './api-gateway';
import { DatabaseResources } from './database';
import { LambdaFactory } from './lambda-factory';

export interface BasketServiceProps {
  lambdaFactory: LambdaFactory;
  database: DatabaseResources;
  apiGateway: ApiGatewayResources;
  authorizer: HttpJwtAuthorizer;
  authEnvironment: Record<string, string>;
}

/**
 * Agrupa as funções Lambda, permissões IAM de menor privilégio e rotas HTTP
 * do microsserviço de Carrinho (Basket).
 */
export class BasketService {
  public readonly getCartFunction: nodejs.NodejsFunction;
  public readonly addItemFunction: nodejs.NodejsFunction;
  public readonly updateItemFunction: nodejs.NodejsFunction;
  public readonly removeItemFunction: nodejs.NodejsFunction;

  constructor(props: BasketServiceProps) {
    const { lambdaFactory, database, apiGateway, authorizer, authEnvironment } = props;

    // 1. GET /api/cart -> leitura apenas da tabela Carts
    this.getCartFunction = lambdaFactory.createNodeFunction({
      id: 'GetCartFunction',
      backendEntry: 'basket/get-cart/index.js',
      environment: {
        ...authEnvironment,
        CARTS_TABLE: database.cartsTable.tableName,
      },
    });
    database.cartsTable.grantReadData(this.getCartFunction);

    apiGateway.addProtectedRoute({
      path: '/api/cart',
      methods: [apigateway.HttpMethod.GET],
      integrationId: 'GetCartIntegration',
      handler: this.getCartFunction,
      authorizer,
    });

    // 2. POST /api/cart/items -> leitura em Products e leitura/escrita em Carts
    this.addItemFunction = lambdaFactory.createNodeFunction({
      id: 'AddCartItemFunction',
      backendEntry: 'basket/add-item/index.js',
      environment: {
        ...authEnvironment,
        PRODUCTS_TABLE: database.productsTable.tableName,
        CARTS_TABLE: database.cartsTable.tableName,
      },
    });
    database.productsTable.grantReadData(this.addItemFunction);
    database.cartsTable.grantReadWriteData(this.addItemFunction);

    apiGateway.addProtectedRoute({
      path: '/api/cart/items',
      methods: [apigateway.HttpMethod.POST],
      integrationId: 'AddCartItemIntegration',
      handler: this.addItemFunction,
      authorizer,
    });

    // 3. PATCH /api/cart/items/{productId} -> leitura/escrita em Carts
    this.updateItemFunction = lambdaFactory.createNodeFunction({
      id: 'UpdateCartItemFunction',
      backendEntry: 'basket/update-item/index.js',
      environment: {
        ...authEnvironment,
        CARTS_TABLE: database.cartsTable.tableName,
      },
    });
    database.cartsTable.grantReadWriteData(this.updateItemFunction);

    apiGateway.addProtectedRoute({
      path: '/api/cart/items/{productId}',
      methods: [apigateway.HttpMethod.PATCH],
      integrationId: 'UpdateCartItemIntegration',
      handler: this.updateItemFunction,
      authorizer,
    });

    // 4. DELETE /api/cart/items/{productId} -> leitura/escrita em Carts
    this.removeItemFunction = lambdaFactory.createNodeFunction({
      id: 'RemoveCartItemFunction',
      backendEntry: 'basket/remove-item/index.js',
      environment: {
        ...authEnvironment,
        CARTS_TABLE: database.cartsTable.tableName,
      },
    });
    database.cartsTable.grantReadWriteData(this.removeItemFunction);

    apiGateway.addProtectedRoute({
      path: '/api/cart/items/{productId}',
      methods: [apigateway.HttpMethod.DELETE],
      integrationId: 'RemoveCartItemIntegration',
      handler: this.removeItemFunction,
      authorizer,
    });
  }
}
