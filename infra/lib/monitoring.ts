import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

export interface MonitoringResourcesProps {
  monitoredFunctions: Array<{ id: string; fn: lambda.IFunction; description: string }>;
  deadLetterQueues: Array<{ id: string; queue: sqs.IQueue; description: string }>;
}

/**
 * Gerencia alarmes CloudWatch para falhas em Lambdas críticas e acúmulo de mensagens em DLQs.
 */
export class MonitoringResources {
  public readonly alarms: cloudwatch.Alarm[] = [];
  public readonly alertTopic: sns.Topic;

  constructor(scope: Construct, props: MonitoringResourcesProps) {
    this.alertTopic = new sns.Topic(scope, 'OperationsAlertTopic', {
      topicName: 'doce-mel-operations-alerts',
    });

    const alertEmail = scope.node.tryGetContext('alertEmail');
    if (typeof alertEmail === 'string' && alertEmail.trim()) {
      new sns.CfnSubscription(scope, 'OperationsAlertEmailSubscription', {
        topicArn: this.alertTopic.topicArn,
        protocol: 'email',
        endpoint: alertEmail.trim(),
      });
    }

    const configuredBudget = scope.node.tryGetContext('monthlyBudgetUsd');
    const parsedBudget = Number(configuredBudget);
    const monthlyBudgetUsd = Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : 20;
    new budgets.CfnBudget(scope, 'MonthlyCostBudget', {
      budget: {
        budgetName: 'DoceMel-Monthly-Cost',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: monthlyBudgetUsd,
          unit: 'USD',
        },
      },
      notificationsWithSubscribers:
        typeof alertEmail === 'string' && alertEmail.trim()
          ? [
              {
                notification: {
                  notificationType: 'ACTUAL',
                  comparisonOperator: 'GREATER_THAN',
                  threshold: 80,
                  thresholdType: 'PERCENTAGE',
                },
                subscribers: [
                  {
                    subscriptionType: 'EMAIL',
                    address: alertEmail.trim(),
                  },
                ],
              },
            ]
          : undefined,
    });

    new cdk.CfnOutput(scope, 'OperationsAlertTopicArn', {
      value: this.alertTopic.topicArn,
      description: 'SNS topic used by CloudWatch alarms',
    });

    for (const item of props.monitoredFunctions) {
      const alarm = new cloudwatch.Alarm(scope, `${item.id}ErrorAlarm`, {
        alarmDescription: item.description,
        metric: item.fn.metricErrors({
          period: cdk.Duration.minutes(5),
          statistic: 'Sum',
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });

      alarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));
      this.alarms.push(alarm);
    }

    for (const dlq of props.deadLetterQueues) {
      const alarm = new cloudwatch.Alarm(scope, `${dlq.id}MessagesAlarm`, {
        alarmDescription: dlq.description,
        metric: dlq.queue.metricApproximateNumberOfMessagesVisible({
          period: cdk.Duration.minutes(5),
          statistic: 'Maximum',
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });

      alarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));
      this.alarms.push(alarm);
    }
  }
}

