import { CfnOutput, RemovalPolicy } from "aws-cdk-lib";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { Construct } from "constructs";

/**
 * The gateway's DynamoDB state tables, as in local mode (`scripts/config.mjs`): one string
 * partition key `pk`, on-demand billing, removed with the stack. `expiresAt` (epoch seconds) is the
 * TTL attribute. DynamoDB Local ignores TTL, so expiry must be checked once in AWS.
 */
export class GatewayState extends Construct {
  readonly idempotency: Table;
  readonly rateLimits: Table;
  readonly circuits: Table;
  readonly budgets: Table;
  readonly jobs: Table;

  constructor(scope: Construct, id: string) {
    super(scope, id);
    this.idempotency = this.#table("Idempotency", "IdempotencyTableName");
    this.rateLimits = this.#table("RateLimits", "RateLimitsTableName");
    this.circuits = this.#table("Circuits", "CircuitsTableName");
    this.budgets = this.#table("Budgets", "BudgetsTableName");
    this.jobs = this.#table("Jobs", "JobsTableName");
  }

  #table(id: string, outputName: string): Table {
    const table = new Table(this, id, {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      removalPolicy: RemovalPolicy.DESTROY,
    });
    new CfnOutput(this, outputName, { value: table.tableName });
    return table;
  }
}
