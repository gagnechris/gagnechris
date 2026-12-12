import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import { CfnAnalyzer } from 'aws-cdk-lib/aws-accessanalyzer';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { ReadWriteType, Trail } from 'aws-cdk-lib/aws-cloudtrail';
import { EventField, Rule, RuleTargetInput } from 'aws-cdk-lib/aws-events';
import { SnsTopic } from 'aws-cdk-lib/aws-events-targets';
import { CfnDetector } from 'aws-cdk-lib/aws-guardduty';
import { Effect, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  ObjectOwnership,
  StorageClass,
} from 'aws-cdk-lib/aws-s3';
import { Topic, CfnSubscription } from 'aws-cdk-lib/aws-sns';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from 'aws-cdk-lib/custom-resources';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { ssmParameterName } from '../config/constants.js';
import type { EnvironmentConfig } from '../config/environments.js';
import {
  awsCustomResourceHandler,
  describeAwsCustomResourceHandler,
} from '../constructs/custom-resource-handlers.js';

const PROJECT_TAG_KEY = 'project';
// Every application in the account; each one tags its stacks `project=<name>`.
const ACCOUNT_PROJECTS = ['gagnechris', 'extracredit'] as const;
const COST_ALLOCATION_BACKFILL_FROM = '2026-09-01T00:00:00Z';
// gagnechris charges billed with no resource, so no tag can reach them: alarm
// monitoring and the per-run restore testing fee. Revisit if another project
// in the account adds alarms or restore tests.
const UNTAGGABLE_GAGNECHRIS_USAGE_TYPES = [
  'CW:AlarmMonitorUsage',
  'USE1-RT-RecoveryPoint-FixedFee',
];
// GuardDuty bills per account, not per tagged resource. The detector lives in
// this stack, so it counts as gagnechris spend.
const UNTAGGABLE_GAGNECHRIS_SERVICES = ['Amazon GuardDuty'];

export interface GuardrailsStackProps extends StackProps {
  readonly config: EnvironmentConfig;
  readonly monthlyBudgetUsd?: number;
  readonly unattributedMonthlyBudgetUsd?: number;
  readonly trailRetentionDays?: number;
}

// GuardDuty severity runs 1.0 to 8.9 (and up to 10 for attack sequences); 4.0 and up is Medium.
const GUARDDUTY_ALERT_MIN_SEVERITY = 4;
const GUARDDUTY_FEATURES = {
  S3_DATA_EVENTS: 'ENABLED',
  LAMBDA_NETWORK_LOGS: 'ENABLED',
  EKS_AUDIT_LOGS: 'DISABLED',
  EBS_MALWARE_PROTECTION: 'DISABLED',
  RDS_LOGIN_EVENTS: 'DISABLED',
  RUNTIME_MONITORING: 'DISABLED',
  AI_PROTECTION: 'DISABLED',
  AI_ANALYST: 'DISABLED',
} as const;

export class GuardrailsStack extends Stack {
  readonly alertsTopic: Topic;

  constructor(scope: Construct, id: string, props: GuardrailsStackProps) {
    super(scope, id, props);

    const {
      config,
      monthlyBudgetUsd = 25,
      unattributedMonthlyBudgetUsd = 5,
      trailRetentionDays = 90,
    } = props;
    const email = config.alertsEmail;

    this.alertsTopic = new Topic(this, 'Alerts', {
      displayName: `gagnechris-${config.name}-alerts`,
      enforceSSL: true,
    });
    // Keep this logical id: the subscription behind the previous id was deleted
    // outside CloudFormation. A new id needs the SNS email confirmed again.
    new CfnSubscription(this, 'AlertsEmailV2', {
      topicArn: this.alertsTopic.topicArn,
      protocol: 'email',
      endpoint: email,
    });

    this.alertsTopic.addToResourcePolicy(
      new PolicyStatement({
        sid: 'AllowCloudWatchAlarmsPublish',
        principals: [new ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertsTopic.topicArn],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
        },
      }),
    );

    NagSuppressions.addResourceSuppressions(this.alertsTopic, [
      {
        id: 'AwsSolutions-SNS2',
        reason:
          'Default AWS-managed SNS encryption is enough for alert fan-out; customer-managed KMS adds cost for a personal account.',
      },
    ]);

    const trailBucket = new Bucket(this, 'CloudTrailLogs', {
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: config.statefulRemovalPolicy,
      autoDeleteObjects: config.statefulRemovalPolicy === RemovalPolicy.DESTROY,
      lifecycleRules: [
        {
          id: 'ExpireCloudTrailObjects',
          enabled: true,
          transitions: [
            {
              storageClass: StorageClass.INFREQUENT_ACCESS,
              transitionAfter: Duration.days(30),
            },
          ],
          expiration: Duration.days(trailRetentionDays),
          noncurrentVersionExpiration: Duration.days(30),
        },
      ],
    });

    NagSuppressions.addResourceSuppressions(trailBucket, [
      {
        id: 'AwsSolutions-S1',
        reason:
          'This bucket is the CloudTrail log destination; adding access logging would recurse into another log bucket for little gain on a personal account.',
      },
    ]);

    new Trail(this, 'AccountTrail', {
      bucket: trailBucket,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      // Cost: S3 + file validation is enough.
      sendToCloudWatchLogs: false,
      managementEvents: ReadWriteType.ALL,
    });

    // Budget tag filters only see a tag once it is an active cost allocation
    // tag; there is no CloudFormation type for that account setting.
    const handler = awsCustomResourceHandler(
      this,
      `gagnechris-${config.name}-guardrails-setup`,
    );
    const costAllocationTag = new AwsCustomResource(
      this,
      'ActivateProjectCostAllocationTag',
      {
        ...handler,
        installLatestAwsSdk: false,
        onCreate: {
          service: 'CostExplorer',
          action: 'updateCostAllocationTagsStatus',
          parameters: {
            CostAllocationTagsStatus: [
              { TagKey: PROJECT_TAG_KEY, Status: 'Active' },
            ],
          },
          physicalResourceId: PhysicalResourceId.of(
            `ProjectCostAllocationTag-${this.account}`,
          ),
        },
        onUpdate: {
          service: 'CostExplorer',
          action: 'updateCostAllocationTagsStatus',
          parameters: {
            CostAllocationTagsStatus: [
              { TagKey: PROJECT_TAG_KEY, Status: 'Active' },
            ],
          },
          physicalResourceId: PhysicalResourceId.of(
            `ProjectCostAllocationTag-${this.account}`,
          ),
        },
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ['ce:UpdateCostAllocationTagsStatus'],
            resources: ['*'],
          }),
        ]),
      },
    );

    // Activation only tags spend from then on. Without the backfill the
    // unattributed budget counts the whole current month as untagged.
    const costAllocationBackfill = new AwsCustomResource(
      this,
      'BackfillProjectCostAllocationTag',
      {
        ...handler,
        installLatestAwsSdk: false,
        onCreate: {
          service: 'CostExplorer',
          action: 'startCostAllocationTagBackfill',
          parameters: { BackfillFrom: COST_ALLOCATION_BACKFILL_FROM },
          physicalResourceId: PhysicalResourceId.of(
            `ProjectCostAllocationBackfill-${this.account}`,
          ),
        },
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ['ce:StartCostAllocationTagBackfill'],
            resources: ['*'],
          }),
        ]),
      },
    );
    costAllocationBackfill.node.addDependency(costAllocationTag);

    for (const resource of [costAllocationTag, costAllocationBackfill]) {
      NagSuppressions.addResourceSuppressions(
        resource,
        [
          {
            id: 'AwsSolutions-IAM5',
            reason:
              'Cost allocation tag actions are account-scoped and require Resource "*".',
          },
        ],
        true,
      );
    }

    // A change to a budget's notifications replaces the budget, and
    // CloudFormation won't replace a named resource under the same name.
    const budgetName = `gagnechris-${config.name}-monthly-cost`;
    const unattributedBudgetName = `account-unattributed-monthly-cost`;
    // Email only: an SNS subscriber too would send each alert twice, since
    // the alerts topic emails the same address.
    const subscribers = [{ subscriptionType: 'EMAIL', address: email }];
    const notificationsWithSubscribers = [
      ...[50, 80, 100].map((threshold) => ({
        notification: {
          notificationType: 'ACTUAL',
          comparisonOperator: 'GREATER_THAN',
          threshold,
          thresholdType: 'PERCENTAGE',
        },
        subscribers,
      })),
      {
        notification: {
          notificationType: 'FORECASTED',
          comparisonOperator: 'GREATER_THAN',
          threshold: 100,
          thresholdType: 'PERCENTAGE',
        },
        subscribers,
      },
    ];

    const projectBudget = new CfnBudget(this, 'MonthlyCostBudget', {
      budget: {
        budgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: monthlyBudgetUsd,
          unit: 'USD',
        },
        filterExpression: {
          or: [
            {
              tags: {
                key: PROJECT_TAG_KEY,
                values: ['gagnechris'],
                matchOptions: ['EQUALS'],
              },
            },
            {
              dimensions: {
                key: 'USAGE_TYPE',
                values: UNTAGGABLE_GAGNECHRIS_USAGE_TYPES,
                matchOptions: ['EQUALS'],
              },
            },
            {
              dimensions: {
                key: 'SERVICE',
                values: UNTAGGABLE_GAGNECHRIS_SERVICES,
                matchOptions: ['EQUALS'],
              },
            },
          ],
        },
      },
      notificationsWithSubscribers,
    });
    projectBudget.node.addDependency(costAllocationTag);

    // Each application in the account budgets its own `project` tag; this
    // catches the rest. Domain renewals are known yearly charges, and tax
    // follows the other lines, so neither counts here.
    const unattributedBudget = new CfnBudget(this, 'UnattributedCostBudget', {
      budget: {
        budgetName: unattributedBudgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: unattributedMonthlyBudgetUsd,
          unit: 'USD',
        },
        filterExpression: {
          and: [
            {
              not: {
                tags: {
                  key: PROJECT_TAG_KEY,
                  values: [...ACCOUNT_PROJECTS],
                  matchOptions: ['EQUALS'],
                },
              },
            },
            {
              not: {
                dimensions: {
                  key: 'SERVICE',
                  values: [
                    'Amazon Registrar',
                    'Tax',
                    ...UNTAGGABLE_GAGNECHRIS_SERVICES,
                  ],
                  matchOptions: ['EQUALS'],
                },
              },
            },
            {
              not: {
                dimensions: {
                  key: 'USAGE_TYPE',
                  values: UNTAGGABLE_GAGNECHRIS_USAGE_TYPES,
                  matchOptions: ['EQUALS'],
                },
              },
            },
          ],
        },
      },
      notificationsWithSubscribers,
    });
    unattributedBudget.node.addDependency(costAllocationBackfill);

    // No native CFN type for account-level S3 BPA.
    const accountBpa = new AwsCustomResource(
      this,
      'EnableAccountS3BlockPublicAccess',
      {
        ...handler,
        installLatestAwsSdk: false,
        onCreate: {
          service: 'S3Control',
          action: 'putPublicAccessBlock',
          parameters: {
            AccountId: this.account,
            PublicAccessBlockConfiguration: {
              BlockPublicAcls: true,
              IgnorePublicAcls: true,
              BlockPublicPolicy: true,
              RestrictPublicBuckets: true,
            },
          },
          physicalResourceId: PhysicalResourceId.of(
            `AccountS3BlockPublicAccess-${this.account}`,
          ),
        },
        onUpdate: {
          service: 'S3Control',
          action: 'putPublicAccessBlock',
          parameters: {
            AccountId: this.account,
            PublicAccessBlockConfiguration: {
              BlockPublicAcls: true,
              IgnorePublicAcls: true,
              BlockPublicPolicy: true,
              RestrictPublicBuckets: true,
            },
          },
          physicalResourceId: PhysicalResourceId.of(
            `AccountS3BlockPublicAccess-${this.account}`,
          ),
        },
        // Leave account BPA in place if the stack is deleted.
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: [
              's3:PutAccountPublicAccessBlock',
              's3:GetAccountPublicAccessBlock',
            ],
            resources: ['*'],
          }),
        ]),
      },
    );

    NagSuppressions.addResourceSuppressions(
      accountBpa,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'PutAccountPublicAccessBlock is account-scoped and requires Resource "*".',
        },
      ],
      true,
    );

    // No CFN type for EBS encryption by default either. It is per region; the
    // account only uses us-east-1.
    const ebsDefaultEncryption = new AwsCustomResource(
      this,
      'EnableEbsEncryptionByDefault',
      {
        ...handler,
        installLatestAwsSdk: false,
        onCreate: {
          service: 'EC2',
          action: 'enableEbsEncryptionByDefault',
          physicalResourceId: PhysicalResourceId.of(
            `EbsEncryptionByDefault-${this.account}-${this.region}`,
          ),
        },
        onUpdate: {
          service: 'EC2',
          action: 'enableEbsEncryptionByDefault',
          physicalResourceId: PhysicalResourceId.of(
            `EbsEncryptionByDefault-${this.account}-${this.region}`,
          ),
        },
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: [
              'ec2:EnableEbsEncryptionByDefault',
              'ec2:GetEbsEncryptionByDefault',
            ],
            resources: ['*'],
          }),
        ]),
      },
    );

    NagSuppressions.addResourceSuppressions(
      ebsDefaultEncryption,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'EnableEbsEncryptionByDefault is a regional account setting and requires Resource "*".',
        },
      ],
      true,
    );

    describeAwsCustomResourceHandler(
      this,
      'activates and backfills the project cost allocation tag, sets account-level S3 Block Public Access and EBS encryption by default, and sets GuardDuty features',
    );

    new CfnAnalyzer(this, 'AccountAccessAnalyzer', {
      analyzerName: `gagnechris-${config.name}-account`,
      type: 'ACCOUNT',
    });

    // Features are set through UpdateDetector, not the CFN property: GuardDuty
    // reports every feature it knows, including EKS_RUNTIME_MONITORING, which
    // can't be declared next to RUNTIME_MONITORING, so a declared list always
    // shows as drift. Undeclared properties are not drift-checked.
    const detector = new CfnDetector(this, 'GuardDutyDetector', {
      enable: true,
      findingPublishingFrequency: 'FIFTEEN_MINUTES',
    });
    // Off: paid protection plans for services this account doesn't run.
    const updateDetectorFeatures = {
      service: 'GuardDuty',
      action: 'updateDetector',
      parameters: {
        DetectorId: detector.attrId,
        Features: Object.entries(GUARDDUTY_FEATURES).map(([Name, Status]) => ({
          Name,
          Status,
        })),
      },
      physicalResourceId: PhysicalResourceId.of(
        `GuardDutyFeatures-${this.account}-${this.region}`,
      ),
    };
    const guardDutyFeatures = new AwsCustomResource(
      this,
      'SetGuardDutyFeatures',
      {
        ...handler,
        installLatestAwsSdk: false,
        onCreate: updateDetectorFeatures,
        onUpdate: updateDetectorFeatures,
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ['guardduty:UpdateDetector'],
            resources: [
              `arn:${this.partition}:guardduty:${this.region}:${this.account}:detector/${detector.attrId}`,
            ],
          }),
        ]),
      },
    );
    guardDutyFeatures.node.addDependency(detector);

    new Rule(this, 'GuardDutyFindingAlert', {
      ruleName: `gagnechris-${config.name}-guardduty-findings`,
      description: 'Email GuardDuty findings of medium severity or higher.',
      eventPattern: {
        source: ['aws.guardduty'],
        detailType: ['GuardDuty Finding'],
        detail: {
          severity: [{ numeric: ['>=', GUARDDUTY_ALERT_MIN_SEVERITY] }],
        },
      },
      targets: [
        new SnsTopic(this.alertsTopic, {
          message: RuleTargetInput.fromText(
            `GuardDuty finding (severity ${EventField.fromPath('$.detail.severity')}): ${EventField.fromPath('$.detail.title')}. Type ${EventField.fromPath('$.detail.type')} in ${EventField.fromPath('$.region')}. Details: https://console.aws.amazon.com/guardduty/home?region=${EventField.fromPath('$.region')}#/findings?macros=current&fId=${EventField.fromPath('$.detail.id')}`,
          ),
        }),
      ],
    });

    new CfnOutput(this, 'GuardDutyDetectorId', {
      value: detector.attrId,
      description: 'GuardDuty detector in this region.',
    });

    new StringParameter(this, 'AlertsTopicArnParam', {
      parameterName: ssmParameterName(config.name, 'alertsTopicArn'),
      stringValue: this.alertsTopic.topicArn,
    });

    new CfnOutput(this, 'AlertsTopicArn', {
      value: this.alertsTopic.topicArn,
      description: 'SNS topic for operational alerts (subscribe alarms here).',
    });

    new CfnOutput(this, 'CloudTrailBucketName', {
      value: trailBucket.bucketName,
      description: 'S3 bucket receiving multi-region CloudTrail logs.',
    });

    new CfnOutput(this, 'MonthlyBudgetName', {
      value: budgetName,
      description: `Monthly COST budget for project=gagnechris (${monthlyBudgetUsd} USD).`,
    });

    new CfnOutput(this, 'UnattributedBudgetName', {
      value: unattributedBudgetName,
      description: `Monthly COST budget for spend outside every project tag (${unattributedMonthlyBudgetUsd} USD).`,
    });
  }
}
