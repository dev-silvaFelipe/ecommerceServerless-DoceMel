import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

/**
 * Gerencia os recursos de banco de dados DynamoDB da loja Doce Mel.
 * Recebe o escopo da stack para preservar os IDs lógicos já implantados.
 */
export class DatabaseResources {
  public readonly productsTable: dynamodb.Table;
  public readonly cartsTable: dynamodb.Table;
  public readonly ordersTable: dynamodb.Table;
  public readonly orderCodeCountersTable: dynamodb.Table;
  public readonly idempotencyTable: dynamodb.Table;
  public readonly outboxTable: dynamodb.Table;

  constructor(private readonly scope: Construct) {
    this.productsTable = new dynamodb.Table(this.scope, 'ProductsTable', {
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.NUMBER,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.cartsTable = new dynamodb.Table(this.scope, 'CartsTable', {
      partitionKey: {
        name: 'userId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'productId',
        type: dynamodb.AttributeType.NUMBER,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.ordersTable = new dynamodb.Table(this.scope, 'OrdersTable', {
      partitionKey: {
        name: 'orderId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.ordersTable.addGlobalSecondaryIndex({
      indexName: 'UserOrdersIndex',
      partitionKey: {
        name: 'userId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'createdAt',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.ordersTable.addGlobalSecondaryIndex({
      indexName: 'StoreOrdersIndex',
      partitionKey: {
        name: 'storeId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'createdAt',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.orderCodeCountersTable = new dynamodb.Table(this.scope, 'OrderCodeCountersTable', {
      partitionKey: {
        name: 'date',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.idempotencyTable = new dynamodb.Table(this.scope, 'IdempotencyTable', {
      partitionKey: {
        name: 'idempotencyId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.outboxTable = new dynamodb.Table(this.scope, 'OutboxTable', {
      partitionKey: {
        name: 'eventId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      stream: dynamodb.StreamViewType.NEW_IMAGE,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
  }

  /**
   * Registra os Outputs do CloudFormation referentes às tabelas DynamoDB.
   */
  public registerOutputs(): void {
    new cdk.CfnOutput(this.scope, 'ProductsTableName', {
      value: this.productsTable.tableName,
    });

    new cdk.CfnOutput(this.scope, 'CartsTableName', {
      value: this.cartsTable.tableName,
    });

    new cdk.CfnOutput(this.scope, 'OrdersTableName', {
      value: this.ordersTable.tableName,
    });

    new cdk.CfnOutput(this.scope, 'OrderCodeCountersTableName', {
      value: this.orderCodeCountersTable.tableName,
    });

    new cdk.CfnOutput(this.scope, 'IdempotencyTableName', {
      value: this.idempotencyTable.tableName,
    });

    new cdk.CfnOutput(this.scope, 'OutboxTableName', {
      value: this.outboxTable.tableName,
    });
  }
}
