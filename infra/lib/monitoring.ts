import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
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

  constructor(scope: Construct, props: MonitoringResourcesProps) {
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

      this.alarms.push(alarm);
    }
  }
}

