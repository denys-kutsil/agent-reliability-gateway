import { CfnOutput, Duration } from "aws-cdk-lib";
import { Alarm, ComparisonOperator, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import { Topic } from "aws-cdk-lib/aws-sns";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";

/** After this many failed deliveries SQS moves a message to the dead-letter queue. */
export const MAX_RECEIVE_COUNT = 3;

/**
 * The queue for async calls, its dead-letter queue (DLQ) and the alert on the DLQ.
 *
 * - Visibility timeout 90 s: longer than the worker's lease (60 s). While a worker runs, the
 *   message is hidden; if the worker dies, the message comes back only after the lease is over, so
 *   the next worker can take the job over.
 * - A message that fails `MAX_RECEIVE_COUNT` times goes to the DLQ and stays there 14 days. The
 *   DLQ is a signal, not a bin: anything in it needs a person to look.
 * - The alarm fires when the DLQ holds at least one message and sends it to the alerts topic.
 *   Add an email or chat subscription to the topic to receive it.
 * - Standard SQS queue, SQS-managed encryption (no custom KMS key, to stay at $0).
 */
export class AsyncJobs extends Construct {
  readonly queue: Queue;
  readonly deadLetterQueue: Queue;
  readonly alertsTopic: Topic;
  readonly dlqAlarm: Alarm;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    this.deadLetterQueue = new Queue(this, "JobsDlq", {
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
    });
    this.queue = new Queue(this, "JobsQueue", {
      visibilityTimeout: Duration.seconds(90),
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_RECEIVE_COUNT },
      enforceSSL: true,
    });

    this.alertsTopic = new Topic(this, "AlertsTopic");
    this.dlqAlarm = new Alarm(this, "DlqNotEmptyAlarm", {
      alarmDescription: "A job message failed every delivery and is in the dead-letter queue.",
      metric: this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
      }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      // No data means nothing was sent to the DLQ.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    this.dlqAlarm.addAlarmAction(new SnsAction(this.alertsTopic));

    new CfnOutput(this, "JobsQueueUrl", { value: this.queue.queueUrl });
    new CfnOutput(this, "JobsDlqUrl", { value: this.deadLetterQueue.queueUrl });
    new CfnOutput(this, "AlertsTopicArn", { value: this.alertsTopic.topicArn });
  }
}
