import { Stack, Tags, type StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { AsyncJobs } from "./async-jobs.js";
import { GatewayState } from "./gateway-state.js";
import { MockProviders } from "./mock-providers.js";
import { Observability } from "./observability.js";

/**
 * Root stack. Grows task by task: mock providers, the gateway state tables, the async job queue
 * with its DLQ alarm, and the audit bucket with the dashboard now; the worker Lambda later. Keep it inside the $0 rules from CLAUDE.md (no
 * NAT, RDS, ALB, Fargate, EKS, MSK, Secrets Manager, custom KMS keys; Lambda outside a VPC).
 */
export class ArgStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    Tags.of(this).add("project", "agent-reliability-gateway");
    new MockProviders(this, "MockProviders");
    new GatewayState(this, "GatewayState");
    new AsyncJobs(this, "AsyncJobs");
    new Observability(this, "Observability");
  }
}
