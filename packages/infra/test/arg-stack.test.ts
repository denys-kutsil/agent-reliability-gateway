import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ArgStack } from "../lib/arg-stack.js";

// Resource types that cost money outside the free tier. The stack must never contain them.
const FORBIDDEN_TYPES = [
  "AWS::EC2::NatGateway",
  "AWS::EC2::EIP",
  "AWS::EC2::VPC",
  "AWS::RDS::DBInstance",
  "AWS::RDS::DBCluster",
  "AWS::ElasticLoadBalancingV2::LoadBalancer",
  "AWS::ECS::Cluster",
  "AWS::EKS::Cluster",
  "AWS::MSK::Cluster",
  "AWS::SecretsManager::Secret",
  "AWS::KMS::Key",
];

describe("ArgStack", () => {
  const template = Template.fromStack(new ArgStack(new App(), "TestStack"));

  it("contains no resource types that cost money", () => {
    const types = Object.values(template.toJSON().Resources ?? {}).map(
      (r) => (r as { Type: string }).Type,
    );
    for (const forbidden of FORBIDDEN_TYPES) {
      expect(types).not.toContain(forbidden);
    }
  });

  it("serves the mock providers through a Function URL that requires SigV4 (AWS_IAM)", () => {
    template.resourceCountIs("AWS::Lambda::Url", 1);
    template.hasResourceProperties("AWS::Lambda::Url", { AuthType: "AWS_IAM" });
  });

  it("runs the mock Lambda outside a VPC", () => {
    template.hasResourceProperties("AWS::Lambda::Function", {
      Runtime: "nodejs22.x",
      Environment: { Variables: { MOCK_STATE_TABLE: Match.anyValue() } },
      VpcConfig: Match.absent(),
    });
  });

  it("uses an on-demand state table that is removed with the stack", () => {
    template.hasResource("AWS::DynamoDB::Table", {
      Properties: { BillingMode: "PAY_PER_REQUEST" },
      DeletionPolicy: "Delete",
    });
  });

  it("has on-demand idempotency, rate-limit, circuit, budget and jobs tables with a TTL attribute", () => {
    template.resourceCountIs("AWS::DynamoDB::Table", 6); // mock state + the five gateway tables
    const ttl = Object.values(template.findResources("AWS::DynamoDB::Table")).filter(
      (t) =>
        (t as { Properties: { TimeToLiveSpecification?: { AttributeName: string } } }).Properties
          .TimeToLiveSpecification?.AttributeName === "expiresAt",
    );
    expect(ttl).toHaveLength(5);
  });

  it("moves a job message to the DLQ after 3 failed deliveries, and hides it while a worker runs", () => {
    template.resourceCountIs("AWS::SQS::Queue", 2);
    const queues = Object.entries(template.findResources("AWS::SQS::Queue")) as [
      string,
      {
        Properties: {
          RedrivePolicy?: { maxReceiveCount: number; deadLetterTargetArn: unknown };
          VisibilityTimeout?: number;
        };
      },
    ][];
    const main = queues.filter(([, q]) => q.Properties.RedrivePolicy !== undefined);
    expect(main).toHaveLength(1);
    const [[, mainQueue]] = main as [(typeof main)[number]];
    expect(mainQueue.Properties.RedrivePolicy?.maxReceiveCount).toBe(3);
    // longer than the worker's 60 s lease, so a message never returns while its job still runs
    expect(mainQueue.Properties.VisibilityTimeout).toBe(90);
  });

  it("raises an alarm to an SNS topic as soon as the DLQ holds a message", () => {
    template.resourceCountIs("AWS::SNS::Topic", 1);
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "AWS/SQS",
      MetricName: "ApproximateNumberOfMessagesVisible",
      ComparisonOperator: "GreaterThanThreshold",
      Threshold: 0,
      AlarmActions: [Match.anyValue()],
    });
  });

  it("gives the Lambda only the DynamoDB actions it uses, on the state table only", () => {
    const statements = Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
      (p) =>
        (
          p as {
            Properties: {
              PolicyDocument: { Statement: { Action: string[]; Resource: unknown[] }[] };
            };
          }
        ).Properties.PolicyDocument.Statement,
    );
    const actions = statements.flatMap((s) => s.Action).sort();
    expect(actions).toEqual([
      "dynamodb:ConditionCheckItem",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
    ]);
    expect(JSON.stringify(statements.map((s) => s.Resource))).not.toContain('"*"');
  });
  it("keeps audit in a private, encrypted S3 bucket whose objects expire", () => {
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: Match.objectLike({
        ServerSideEncryptionConfiguration: [
          Match.objectLike({ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }),
        ],
      }),
      LifecycleConfiguration: {
        Rules: [Match.objectLike({ ExpirationInDays: 30, Status: "Enabled" })],
      },
    });
    // TLS only
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
  });

  it("has a dashboard that reads the gateway's metric namespace", () => {
    template.resourceCountIs("AWS::CloudWatch::Dashboard", 1);
    const body = JSON.stringify(
      Object.values(template.findResources("AWS::CloudWatch::Dashboard")),
    );
    for (const name of ["Calls", "LatencyMs", "RateLimited", "CircuitOpen", "BudgetExceeded"]) {
      expect(body).toContain(`MetricName=\\\\\\"${name}\\\\\\"`);
    }
    expect(body).toContain("ArgGateway,routeId");
  });
});
