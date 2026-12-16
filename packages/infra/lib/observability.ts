import { CfnOutput, Duration, RemovalPolicy } from "aws-cdk-lib";
import { Dashboard, GraphWidget, MathExpression, type IMetric } from "aws-cdk-lib/aws-cloudwatch";
import { BlockPublicAccess, Bucket, BucketEncryption } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";

/**
 * Namespace of the gateway's EMF metrics. The gateway Lambda gets it as
 * `POWERTOOLS_METRICS_NAMESPACE`, which is how Powertools Metrics reads it, so this is the only
 * place the name is written.
 */
export const METRICS_NAMESPACE = "ArgGateway";

/** Audit objects older than this are deleted, to stay inside the free S3 storage. */
export const AUDIT_RETENTION_DAYS = 30;

/** Reads each metric for all routes at once: routes come from config, not from the stack. */
function perRoute(metricName: string, stat: string, label?: string): IMetric {
  return new MathExpression({
    expression: `SEARCH('{${METRICS_NAMESPACE},routeId} MetricName="${metricName}"', '${stat}', 300)`,
    label: label ?? metricName,
    period: Duration.minutes(5),
  });
}

/**
 * Where audit goes and how to see the gateway at work.
 *
 * - The audit bucket holds JSONL batches under `audit/date=YYYY-MM-DD/`. Private, TLS only,
 *   S3-managed encryption (no custom KMS key, to stay at $0), objects expire after
 *   `AUDIT_RETENTION_DAYS`, and the bucket is emptied and removed with `cdk destroy`.
 * - The dashboard shows calls, errors, p95 latency and how often each protection fired, per route.
 *   (Three dashboards per account are free.)
 */
export class Observability extends Construct {
  readonly auditBucket: Bucket;
  readonly dashboard: Dashboard;

  constructor(scope: Construct, id: string) {
    super(scope, id);

    this.auditBucket = new Bucket(this, "AuditBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(AUDIT_RETENTION_DAYS) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    this.dashboard = new Dashboard(this, "Dashboard", {
      dashboardName: "arg-gateway",
      defaultInterval: Duration.hours(3),
    });
    this.dashboard.addWidgets(
      new GraphWidget({ title: "Calls", left: [perRoute("Calls", "Sum")], width: 12 }),
      new GraphWidget({
        title: "Failures (provider failed or result unknown)",
        left: [perRoute("Failures", "Sum")],
        width: 12,
      }),
    );
    this.dashboard.addWidgets(
      new GraphWidget({
        title: "Latency p95 (ms)",
        left: [perRoute("LatencyMs", "p95", "p95")],
        width: 12,
      }),
      new GraphWidget({
        title: "Retries and reconciled writes",
        left: [perRoute("Retry", "Sum"), perRoute("Reconciled", "Sum")],
        width: 12,
      }),
    );
    this.dashboard.addWidgets(
      new GraphWidget({
        title: "Protections that fired",
        left: [
          perRoute("IdempotentHit", "Sum"),
          perRoute("RateLimited", "Sum"),
          perRoute("CircuitOpen", "Sum"),
          perRoute("BudgetExceeded", "Sum"),
        ],
        width: 24,
      }),
    );

    new CfnOutput(this, "AuditBucketName", { value: this.auditBucket.bucketName });
  }
}
