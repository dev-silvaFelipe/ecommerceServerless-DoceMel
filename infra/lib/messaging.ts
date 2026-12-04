import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DynamoEventSource, SqsDlq, SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { DatabaseResources } from './database';
import { LambdaFactory } from './lambda-factory';

export interface MessagingResourcesProps {
  lambdaFactory: LambdaFactory;
  database: DatabaseResources;
}

/**
 * Gerencia a arquitetura orientada a eventos:
 * Outbox Stream -> Lambda PublishOrderEvent -> EventBridge (CommerceEventBus)
 * -> SQS OrderProcessingQueue (+ DLQs) -> Lambda ProcessOrder.
 */
export class MessagingResources {
  public readonly commerceEventBus: events.EventBus;
  public readonly orderProcessingQueue: sqs.Queue;
  public readonly orderProcessingDlq: sqs.Queue;
  public readonly eventDeliveryDlq: sqs.Queue;
  public readonly outboxPublishDlq: sqs.Queue;
  public readonly orderCreatedRule: events.Rule;
  public readonly orderStatusUpdatedRule: events.Rule;
  public readonly orderStatusAuditLogGroup: logs.LogGroup;
  public readonly publishOrderEventFunction: nodejs.NodejsFunction;
  public readonly processOrderFunction: nodejs.NodejsFunction;

  constructor(
    private readonly scope: Construct,
    props: MessagingResourcesProps
  ) {
    const { lambdaFactory, database } = props;

    // 1. Event Bus dedicado ao domínio da loja
    this.commerceEventBus = new events.EventBus(this.scope, 'CommerceEventBus', {
      eventBusName: 'CommerceEventBus',
    });

    // 2. Filas SQS: principal + DLQs separadas por etapa de entrega
    this.orderProcessingDlq = new sqs.Queue(this.scope, 'OrderProcessingDLQ', {
      queueName: 'OrderProcessingDLQ',
      retentionPeriod: cdk.Duration.days(14),
    });
    this.orderProcessingDlq.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const processOrderTimeout = cdk.Duration.seconds(15);

    this.orderProcessingQueue = new sqs.Queue(this.scope, 'OrderProcessingQueue', {
      queueName: 'OrderProcessingQueue',
      // VisibilityTimeout 6x maior que o timeout da Lambda consumidora
      visibilityTimeout: cdk.Duration.seconds(90),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: {
        queue: this.orderProcessingDlq,
        maxReceiveCount: 3,
      },
    });
    this.orderProcessingQueue.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    this.eventDeliveryDlq = new sqs.Queue(this.scope, 'OrderEventDeliveryDLQ', {
      queueName: 'OrderEventDeliveryDLQ',
      retentionPeriod: cdk.Duration.days(14),
    });
    this.eventDeliveryDlq.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    this.outboxPublishDlq = new sqs.Queue(this.scope, 'OutboxPublishDLQ', {
      queueName: 'OutboxPublishDLQ',
      retentionPeriod: cdk.Duration.days(14),
    });
    this.outboxPublishDlq.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // 3. Regra EventBridge para rotear OrderCreated -> OrderProcessingQueue
    this.orderCreatedRule = new events.Rule(this.scope, 'OrderCreatedRule', {
      eventBus: this.commerceEventBus,
      ruleName: 'OrderCreatedToProcessingQueue',
      description: 'Direciona eventos OrderCreated para a fila de processamento de pedidos',
      eventPattern: {
        source: ['doce-mel.orders'],
        detailType: ['OrderCreated'],
      },
    });

    this.orderCreatedRule.addTarget(
      new targets.SqsQueue(this.orderProcessingQueue, {
        deadLetterQueue: this.eventDeliveryDlq,
        retryAttempts: 3,
      })
    );

    // 3b. Regra EventBridge para auditar eventos OrderStatusUpdated no CloudWatch Logs
    this.orderStatusAuditLogGroup = new logs.LogGroup(this.scope, 'OrderStatusEventsLogGroup', {
      logGroupName: '/aws/events/doce-mel-order-status',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.orderStatusUpdatedRule = new events.Rule(this.scope, 'OrderStatusUpdatedRule', {
      eventBus: this.commerceEventBus,
      ruleName: 'OrderStatusUpdatedToAuditLog',
      description: 'Registra eventos de atualização operacional de status de pedidos',
      eventPattern: {
        source: ['doce-mel.orders'],
        detailType: ['OrderStatusUpdated'],
      },
    });

    this.orderStatusUpdatedRule.addTarget(
      new targets.CloudWatchLogGroup(this.orderStatusAuditLogGroup)
    );

    // 4. Lambda PublishOrderEvent (consumidora do DynamoDB Stream da Outbox)
    this.publishOrderEventFunction = lambdaFactory.createNodeFunction({
      id: 'PublishOrderEventFunction',
      backendEntry: 'workers/publish-order-event/index.js',
      timeout: cdk.Duration.seconds(15),
      environment: {
        EVENT_BUS_NAME: this.commerceEventBus.eventBusName,
        OUTBOX_TABLE: database.outboxTable.tableName,
      },
    });

    this.commerceEventBus.grantPutEventsTo(this.publishOrderEventFunction);
    database.outboxTable.grantReadWriteData(this.publishOrderEventFunction);

    this.publishOrderEventFunction.addEventSource(
      new DynamoEventSource(database.outboxTable, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 10,
        bisectBatchOnError: true,
        reportBatchItemFailures: true,
        retryAttempts: 5,
        onFailure: new SqsDlq(this.outboxPublishDlq),
        filters: [
          lambda.FilterCriteria.filter({
            eventName: lambda.FilterRule.isEqual('INSERT'),
          }),
        ],
      })
    );

    // 5. Lambda ProcessOrder (consumidora da fila SQS OrderProcessingQueue)
    this.processOrderFunction = lambdaFactory.createNodeFunction({
      id: 'ProcessOrderFunction',
      backendEntry: 'workers/process-order/index.js',
      timeout: processOrderTimeout,
      environment: {
        ORDERS_TABLE: database.ordersTable.tableName,
        STORE_ID: 'DOCE_MEL',
      },
    });

    database.ordersTable.grantReadWriteData(this.processOrderFunction);

    this.processOrderFunction.addEventSource(
      new SqsEventSource(this.orderProcessingQueue, {
        batchSize: 10,
        reportBatchItemFailures: true,
      })
    );
  }

  /**
   * Registra os Outputs da camada de mensageria e eventos.
   */
  public registerOutputs(): void {
    new cdk.CfnOutput(this.scope, 'CommerceEventBusName', {
      value: this.commerceEventBus.eventBusName,
    });

    new cdk.CfnOutput(this.scope, 'OrderProcessingQueueUrl', {
      value: this.orderProcessingQueue.queueUrl,
    });

    new cdk.CfnOutput(this.scope, 'OrderProcessingDLQUrl', {
      value: this.orderProcessingDlq.queueUrl,
    });
  }
}

