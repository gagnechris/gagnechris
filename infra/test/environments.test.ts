import { Aspects, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { AwsSolutionsChecks, NagSuppressions } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { applyStandardTags } from '../lib/aspects/standard-tags.js';
import {
  ACTIVE_ENVIRONMENT,
  getEnvironment,
  parseEnvironmentName,
  resolveAccountId,
  resolveAlertsEmail,
} from '../lib/config/environments.js';
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager';
import { Distribution } from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { AuthStack } from '../lib/stacks/auth-stack.js';
import {
  ApiStack,
  USER_ADMIN_COGNITO_ACTIONS,
} from '../lib/stacks/api-stack.js';
import { CertificateStack } from '../lib/stacks/certificate-stack.js';
import { SiteStack } from '../lib/stacks/site-stack.js';
import { DnsStack } from '../lib/stacks/dns-stack.js';
import { DataStack } from '../lib/stacks/data-stack.js';
import { EmailStack } from '../lib/stacks/email-stack.js';
import { GuardrailsStack } from '../lib/stacks/guardrails-stack.js';
import {
  CDK_DEFAULT_BOOTSTRAP_QUALIFIER,
  CiDeployRoleStack,
} from '../lib/stacks/ci-deploy-role-stack.js';
import { PublisherStack } from '../lib/stacks/publisher-stack.js';
import { alertsTopicAlarmActions } from './helpers/alerts-topic.js';
import { expectEveryFunctionDescribed } from './helpers/function-descriptions.js';
import { testApp } from './helpers/test-app.js';

const testEnv = {
  CDK_ACCOUNT: '123456789012',
  ALERTS_EMAIL: 'alerts@example.com',
};

describe('environments', () => {
  it('defaults to prod and rejects staging', () => {
    expect(ACTIVE_ENVIRONMENT).toBe('prod');
    expect(parseEnvironmentName(undefined)).toBe('prod');
    expect(parseEnvironmentName('prod')).toBe('prod');
    expect(() => parseEnvironmentName('staging')).toThrow(/Unknown env/);
  });

  it('rejects unknown env names', () => {
    expect(() => parseEnvironmentName('dev')).toThrow(/Unknown env/);
  });

  it('resolves account from CDK_ACCOUNT without committing it', () => {
    expect(resolveAccountId({ CDK_ACCOUNT: '123456789012' })).toBe(
      '123456789012',
    );
    expect(() => resolveAccountId({})).toThrow(/account unresolved/i);
  });

  it('resolves alerts email from env or context', () => {
    expect(resolveAlertsEmail(undefined, { ALERTS_EMAIL: 'a@b.co' })).toBe(
      'a@b.co',
    );
    expect(resolveAlertsEmail('c@d.co', {})).toBe('c@d.co');
    expect(() => resolveAlertsEmail(undefined, {})).toThrow(/Alerts email/);
  });

  it('pins region to us-east-1 and uses RETAIN for prod stateful resources', () => {
    const prod = getEnvironment('prod', {
      ...testEnv,
      CDK_DEFAULT_REGION: 'us-west-2',
    });
    expect(prod.statefulRemovalPolicy).toBe(RemovalPolicy.RETAIN);
    expect(prod.domainName).toBe('gagnechris.com');
    expect(prod.region).toBe('us-east-1');
    expect(prod.account).toBe('123456789012');
    expect(prod.alertsEmail).toBe('alerts@example.com');
  });
});

describe('standard tags and removal policy', () => {
  it('applies project, env, and managed-by tags', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const stack = new Stack(app, 'TagStack', {
      env: { account: config.account, region: config.region },
    });
    applyStandardTags(stack, config);

    const bucket = new Bucket(stack, 'TagProbe', {
      removalPolicy: config.statefulRemovalPolicy,
    });
    NagSuppressions.addResourceSuppressions(
      bucket,
      [
        {
          id: 'AwsSolutions-S1',
          reason: 'Test probe bucket only; not deployed.',
        },
        {
          id: 'AwsSolutions-S10',
          reason: 'Test probe bucket only; not deployed.',
        },
      ],
      true,
    );
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(stack);
    const buckets = template.findResources('AWS::S3::Bucket');
    const tags = Object.values(buckets)[0]?.Properties?.Tags as
      Array<{ Key: string; Value: string }> | undefined;
    expect(tags).toEqual(
      expect.arrayContaining([
        { Key: 'project', Value: 'gagnechris' },
        { Key: 'env', Value: 'prod' },
        { Key: 'managed-by', Value: 'cdk' },
      ]),
    );
  });

  it('retains prod stateful buckets', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const stack = new Stack(app, 'Probe');
    applyStandardTags(stack, config);
    const bucket = new Bucket(stack, 'Data', {
      removalPolicy: config.statefulRemovalPolicy,
    });
    NagSuppressions.addResourceSuppressions(
      bucket,
      [
        { id: 'AwsSolutions-S1', reason: 'Test probe only.' },
        { id: 'AwsSolutions-S10', reason: 'Test probe only.' },
      ],
      true,
    );

    const template = Template.fromStack(stack);
    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
  });
});

describe('GuardrailsStack', () => {
  it('defines budget, CloudTrail, SNS, account BPA, and Access Analyzer', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const stack = new GuardrailsStack(app, 'Guardrails-prod', {
      env: { account: config.account, region: config.region },
      config,
    });
    applyStandardTags(stack, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(stack);

    expect(Object.values(expectEveryFunctionDescribed(template))).toEqual([
      expect.stringMatching(/^Guardrails-prod CDK AwsCustomResource handler: /),
    ]);
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'gagnechris-prod-guardrails-setup',
      LoggingConfig: {
        LogGroup: {
          Ref: Match.stringLikeRegexp('^AwsCustomResourceHandlerLogs'),
        },
      },
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gagnechris-prod-guardrails-setup',
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/aws/lambda/gagnechris-prod-guardrails-setup',
      RetentionInDays: 14,
    });

    template.hasResourceProperties('AWS::SNS::Topic', {
      DisplayName: 'gagnechris-prod-alerts',
    });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alerts@example.com',
    });

    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'gagnechris-prod-monthly-cost',
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 25, Unit: 'USD' },
        FilterExpression: {
          Or: [
            { Tags: { Key: 'project', Values: ['gagnechris'] } },
            {
              Dimensions: {
                Key: 'USAGE_TYPE',
                Values: [
                  'CW:AlarmMonitorUsage',
                  'USE1-RT-RecoveryPoint-FixedFee',
                ],
              },
            },
            {
              Dimensions: { Key: 'SERVICE', Values: ['Amazon GuardDuty'] },
            },
          ],
        },
      },
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Notification: Match.objectLike({
            NotificationType: 'ACTUAL',
            Threshold: 50,
          }),
        }),
        Match.objectLike({
          Notification: Match.objectLike({
            NotificationType: 'FORECASTED',
            Threshold: 100,
          }),
        }),
      ]),
    });

    const budgets = template.findResources('AWS::Budgets::Budget');
    expect(Object.keys(budgets)).toHaveLength(2);
    for (const budget of Object.values(budgets)) {
      const notifications = (
        budget as {
          Properties: {
            NotificationsWithSubscribers: { Subscribers: unknown[] }[];
          };
        }
      ).Properties.NotificationsWithSubscribers;
      expect(notifications).toHaveLength(4);
      for (const { Subscribers } of notifications) {
        expect(Subscribers).toEqual([
          { SubscriptionType: 'EMAIL', Address: 'alerts@example.com' },
        ]);
      }
    }
    expect(
      JSON.stringify(template.findResources('AWS::SNS::TopicPolicy')),
    ).not.toContain('budgets.amazonaws.com');

    template.resourceCountIs('AWS::CloudTrail::Trail', 1);
    template.hasResourceProperties('AWS::CloudTrail::Trail', {
      IsMultiRegionTrail: true,
      EnableLogFileValidation: true,
      IncludeGlobalServiceEvents: true,
    });

    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'account-unattributed-monthly-cost',
        BudgetLimit: { Amount: 5, Unit: 'USD' },
        FilterExpression: {
          And: [
            {
              Not: {
                Tags: {
                  Key: 'project',
                  Values: ['gagnechris', 'extracredit'],
                },
              },
            },
            {
              Not: {
                Dimensions: {
                  Key: 'SERVICE',
                  Values: ['Amazon Registrar', 'Tax', 'Amazon GuardDuty'],
                },
              },
            },
            {
              Not: {
                Dimensions: {
                  Key: 'USAGE_TYPE',
                  Values: [
                    'CW:AlarmMonitorUsage',
                    'USE1-RT-RecoveryPoint-FixedFee',
                  ],
                },
              },
            },
          ],
        },
      },
    });

    template.resourceCountIs('Custom::AWS', 5);
    expect(
      Object.values(template.findResources('Custom::AWS')).map(
        (r) => JSON.parse(JSON.stringify(r)).Properties.Create,
      ),
    ).toContainEqual(
      expect.stringContaining('"action":"enableEbsEncryptionByDefault"'),
    );

    template.hasResourceProperties('AWS::AccessAnalyzer::Analyzer', {
      Type: 'ACCOUNT',
    });

    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/alerts-topic-arn',
      Type: 'String',
    });
  });
});

describe('CiDeployRoleStack', () => {
  it('creates GitHub OIDC provider plus deploy, diff, and drift roles', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'CiDeps', {
      env: { account: config.account, region: config.region },
    });
    const alertsTopic = new Topic(deps, 'Alerts', { enforceSSL: true });
    const stack = new CiDeployRoleStack(app, 'CiDeployRole-prod', {
      env: { account: config.account, region: config.region },
      config,
      alertsTopic,
    });
    applyStandardTags(stack, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(stack);

    template.resourceCountIs('Custom::AWSCDKOpenIdConnectProvider', 0);
    template.hasResource('AWS::IAM::OIDCProvider', {
      Properties: Match.objectLike({
        Url: 'https://token.actions.githubusercontent.com',
        ClientIdList: ['sts.amazonaws.com'],
      }),
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
    template.resourceCountIs('AWS::Lambda::Function', 0);
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gagnechris-prod-gha-deploy',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Principal: {
              Federated: {
                'Fn::Join': [
                  '',
                  [
                    'arn:',
                    { Ref: 'AWS::Partition' },
                    ':iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
                  ],
                ],
              },
            },
          }),
        ],
      },
    });

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gagnechris-prod-gha-deploy',
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gagnechris-prod-gha-diff',
    });
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gagnechris-prod-gha-drift',
    });

    const roles = Object.values(template.findResources('AWS::IAM::Role'));
    const deploy = roles.find(
      (r) => r.Properties?.RoleName === 'gagnechris-prod-gha-deploy',
    );
    const diff = roles.find(
      (r) => r.Properties?.RoleName === 'gagnechris-prod-gha-diff',
    );
    const drift = roles.find(
      (r) => r.Properties?.RoleName === 'gagnechris-prod-gha-drift',
    );
    const deployTrust = deploy?.Properties?.AssumeRolePolicyDocument
      ?.Statement as Array<{ Condition?: Record<string, unknown> }>;
    expect(deployTrust).toHaveLength(1);
    expect(deployTrust[0]!.Condition).toEqual({
      StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub':
          'repo:gagnechris/gagnechris:environment:prod',
      },
    });
    expect(JSON.stringify(deploy)).toContain('AdministratorAccess');
    expect(JSON.stringify(diff)).toContain('pull_request');
    expect(JSON.stringify(diff)).toContain('ReadOnlyAccess');
    expect(JSON.stringify(drift)).toContain('environment:prod');
    expect(JSON.stringify(drift)).toContain('ReadOnlyAccess');
    expect(JSON.stringify(drift)).not.toContain('AdministratorAccess');

    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const diffPolicy = policies.find(
      (p) =>
        JSON.stringify(p).includes('CdkLookupAssumeRole') &&
        !JSON.stringify(p).includes('CloudFormationDetectDrift'),
    );
    expect(diffPolicy).toBeDefined();
    const policyJson = JSON.stringify(diffPolicy);
    expect(policyJson).toContain('cdk-*-lookup-role-*');
    expect(policyJson).toContain('sts:AssumeRole');
    // AssumeRole on * would escalate to admin via the bootstrap deploy role.
    const statements = (diffPolicy?.Properties?.PolicyDocument?.Statement ??
      []) as Array<{
      Action?: string | string[];
      Resource?: string | string[];
    }>;
    const assumeStar = statements.some((s) => {
      const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
      const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
      return actions.includes('sts:AssumeRole') && resources.includes('*');
    });
    expect(assumeStar).toBe(false);

    const driftPolicy = policies.find((p) =>
      JSON.stringify(p).includes('CloudFormationDetectDrift'),
    );
    expect(driftPolicy).toBeDefined();
    expect(JSON.stringify(driftPolicy)).toContain(
      'cloudformation:DetectStackDrift',
    );
    expect(JSON.stringify(driftPolicy)).toContain('sns:Publish');

    const denyPolicies = policies.filter((p) =>
      JSON.stringify(p).includes('DenyPrivateDataReads'),
    );
    expect(denyPolicies.length).toBeGreaterThanOrEqual(3);
    for (const p of denyPolicies) {
      const json = JSON.stringify(p);
      expect(json).toContain('dynamodb:GetItem');
      expect(json).toContain('dynamodb:PartiQLSelect');
      expect(json).toContain('s3:GetObject');
      expect(json).toContain('"Effect":"Deny"');
      const statements = (p.Properties?.PolicyDocument?.Statement ??
        []) as Array<{
        Sid?: string;
        Effect?: string;
        Action?: string | string[];
        Resource?: string | string[];
      }>;
      const deny = statements.find((s) => s.Sid === 'DenyPrivateDataReads');
      expect(deny?.Effect).toBe('Deny');
      expect(deny?.Resource).toBe('*');
      const denied = Array.isArray(deny?.Action) ? deny.Action : [deny?.Action];
      for (const action of [
        'logs:GetLogEvents',
        'logs:FilterLogEvents',
        'logs:StartQuery',
        'logs:GetQueryResults',
        'logs:StartLiveTail',
        'logs:GetLogRecord',
        'logs:Unmask',
        'xray:BatchGetTraces',
        'xray:GetTraceSummaries',
        'xray:GetTraceGraph',
        'cognito-idp:ListUsers',
        'cognito-idp:ListUsersInGroup',
        'cognito-idp:AdminGetUser',
        'cognito-idp:AdminListGroupsForUser',
      ]) {
        expect(denied).toContain(action);
      }
      // Plan and the deploy lag check read deployed-sha with the drift role.
      expect(denied.some((a) => a?.startsWith('ssm:'))).toBe(false);
    }
    const lookupDeny = denyPolicies.find((p) =>
      JSON.stringify(p).includes(
        `cdk-${CDK_DEFAULT_BOOTSTRAP_QUALIFIER}-lookup-role-`,
      ),
    );
    expect(lookupDeny).toBeDefined();
    expect(JSON.stringify(lookupDeny)).toContain('dynamodb:PartiQLSelect');
  });
});

describe('DnsStack and CertificateStack', () => {
  it('defines apex/www CloudFront aliases, iCloud mail records, and ACM cert', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'DnsDeps', {
      env: { account: config.account, region: config.region },
    });
    const distribution = new Distribution(deps, 'Dist', {
      defaultBehavior: { origin: new HttpOrigin('example.com') },
    });
    const dns = new DnsStack(app, 'Dns-prod', {
      env: { account: config.account, region: config.region },
      config,
      distribution,
      adminDistribution: distribution,
      notebookDistribution: distribution,
      hostedZone: HostedZone.fromHostedZoneAttributes(app, 'Zone', {
        hostedZoneId: 'ZXXXXXXXXXXXX',
        zoneName: 'gagnechris.com',
      }),
    });
    const certificate = new CertificateStack(app, 'Certificate-prod', {
      env: { account: config.account, region: 'us-east-1' },
      config,
    });
    applyStandardTags(dns, config);
    applyStandardTags(certificate, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const dnsTemplate = Template.fromStack(dns);
    expect(Object.values(expectEveryFunctionDescribed(dnsTemplate))).toEqual([
      'Dns-prod CDK AwsCustomResource handler: tags the gagnechris.com hosted zone.',
    ]);
    dnsTemplate.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'gagnechris-prod-dns-setup',
    });
    dnsTemplate.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'gagnechris-prod-dns-setup',
    });
    expect(
      Object.values(dnsTemplate.findResources('Custom::AWS')).map((r) =>
        JSON.parse(r.Properties.Create as string),
      ),
    ).toContainEqual(
      expect.objectContaining({
        service: 'Route53',
        action: 'changeTagsForResource',
        parameters: expect.objectContaining({
          ResourceId: 'ZXXXXXXXXXXXX',
          AddTags: expect.arrayContaining([
            { Key: 'project', Value: 'gagnechris' },
          ]),
        }),
      }),
    );
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'A',
      Name: 'gagnechris.com.',
      AliasTarget: Match.objectLike({
        DNSName: Match.anyValue(),
        HostedZoneId: Match.anyValue(),
      }),
    });
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'AAAA',
      Name: 'gagnechris.com.',
      AliasTarget: Match.objectLike({
        DNSName: Match.anyValue(),
      }),
    });
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'A',
      Name: 'www.gagnechris.com.',
      AliasTarget: Match.objectLike({
        DNSName: Match.anyValue(),
      }),
    });
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'CAA',
    });
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'TXT',
      Name: 'gagnechris.com.',
    });
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'CNAME',
      Name: 'sig1._domainkey.gagnechris.com.',
    });
    dnsTemplate.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'MX',
      Name: 'gagnechris.com.',
      ResourceRecords: ['10 mx01.mail.icloud.com.', '10 mx02.mail.icloud.com.'],
    });

    const certTemplate = Template.fromStack(certificate);
    certTemplate.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'gagnechris.com',
      SubjectAlternativeNames: ['www.gagnechris.com'],
      ValidationMethod: 'DNS',
    });
    certTemplate.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: 'auth.gagnechris.com',
      ValidationMethod: 'DNS',
    });
    certTemplate.resourceCountIs('AWS::CertificateManager::Certificate', 3);
    const siteCerts = Object.values(
      certTemplate.findResources('AWS::CertificateManager::Certificate'),
    ).filter((r) => r.Properties?.DomainName === 'gagnechris.com');
    expect(siteCerts).toHaveLength(1);
    expect(siteCerts[0]?.Properties?.SubjectAlternativeNames).toEqual([
      'www.gagnechris.com',
    ]);
  });
});

describe('AuthStack', () => {
  it('creates admin-only pool with passkeys, MFA, managed login, and clients', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'AuthDeps', {
      env: { account: config.account, region: config.region },
    });
    const certificate = Certificate.fromCertificateArn(
      deps,
      'Cert',
      `arn:aws:acm:us-east-1:${config.account}:certificate/11111111-1111-1111-1111-111111111111`,
    );
    const auth = new AuthStack(app, 'Auth-prod', {
      env: { account: config.account, region: config.region },
      config,
      certificate,
      hostedZone: HostedZone.fromHostedZoneAttributes(app, 'AuthZone', {
        hostedZoneId: 'ZXXXXXXXXXXXX',
        zoneName: 'gagnechris.com',
      }),
    });
    applyStandardTags(auth, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(auth);

    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'gagnechris-prod',
      AdminCreateUserConfig: Match.objectLike({
        AllowAdminCreateUserOnly: true,
      }),
      MfaConfiguration: 'OPTIONAL',
      UserPoolTier: 'ESSENTIALS',
      UsernameAttributes: ['email'],
      Policies: Match.objectLike({
        PasswordPolicy: Match.objectLike({
          MinimumLength: 12,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        }),
        SignInPolicy: Match.objectLike({
          AllowedFirstAuthFactors: Match.arrayWith(['PASSWORD', 'WEB_AUTHN']),
        }),
      }),
      DeletionProtection: 'ACTIVE',
    });

    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'admin-web',
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      ExplicitAuthFlows: Match.arrayWith([
        'ALLOW_USER_SRP_AUTH',
        'ALLOW_USER_AUTH',
      ]),
    });

    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'ios',
      GenerateSecret: false,
    });

    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: 'auth.gagnechris.com',
      ManagedLoginVersion: 2,
    });

    template.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 4);

    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'ios',
      CallbackURLs: ['https://notebook.gagnechris.com/ios/auth/callback'],
      LogoutURLs: ['https://notebook.gagnechris.com/ios/auth/signed-out'],
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'dev-local',
      CallbackURLs: [
        'http://localhost:5173/auth/callback',
        'http://localhost:5174/auth/callback',
        'http://localhost:5175/auth/callback',
      ],
      LogoutURLs: [
        'http://localhost:5173/',
        'http://localhost:5174/',
        'http://localhost:5175/',
      ],
    });
    expect(JSON.stringify(template.toJSON())).not.toContain('localhost:3000');

    template.resourceCountIs('AWS::Cognito::UserPoolGroup', 3);
    template.resourceCountIs('AWS::Cognito::UserPoolUserToGroupAttachment', 3);
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/cognito-dev-client-id',
    });

    template.hasResourceProperties('AWS::Route53::RecordSet', {
      Type: 'A',
      Name: 'auth.gagnechris.com.',
    });

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/cognito-user-pool-id',
    });
  });
});

describe('SiteStack', () => {
  it('creates private S3, CloudFront OAC, security headers, and path rewrite fn', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'Deps', {
      env: { account: config.account, region: config.region },
    });
    const certificate = Certificate.fromCertificateArn(
      deps,
      'Cert',
      `arn:aws:acm:us-east-1:${config.account}:certificate/11111111-1111-1111-1111-111111111111`,
    );
    const alertsTopic = new Topic(deps, 'Alerts', { enforceSSL: true });
    const site = new SiteStack(app, 'Site-prod', {
      env: { account: config.account, region: config.region },
      config,
      certificate,
      appHostsCertificate: certificate,
      alertsTopic,
      notebookMediaBucket: Bucket.fromBucketName(
        deps,
        'NotebookMedia',
        'notebook-media',
      ),
    });
    applyStandardTags(site, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(site);
    const alarmActions = alertsTopicAlarmActions(alertsTopic);

    template.resourceCountIs('AWS::S3::Bucket', 4);
    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });

    template.resourceCountIs('AWS::CloudFront::Distribution', 3);
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 3);
    template.resourceCountIs('AWS::CloudFront::Function', 4);
    template.resourceCountIs('AWS::CloudFront::KeyValueStore', 1);
    template.resourceCountIs('AWS::CloudFront::ResponseHeadersPolicy', 4);

    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: {
        Aliases: ['gagnechris.com', 'www.gagnechris.com'],
        HttpVersion: 'http2and3',
        IPV6Enabled: Match.anyValue(),
        CustomErrorResponses: Match.absent(),
      },
    });

    const records = template.findResources('AWS::Route53::RecordSet');
    expect(Object.keys(records)).toHaveLength(0);

    const bucketPolicies = Object.values(
      template.findResources('AWS::S3::BucketPolicy'),
    );
    expect(JSON.stringify(bucketPolicies)).toContain('s3:ListBucket');

    template.resourceCountIs('AWS::CloudWatch::Alarm', 3);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-cloudfront-5xx',
      Threshold: 5,
      EvaluationPeriods: 2,
      DatapointsToAlarm: 2,
      AlarmActions: alarmActions,
    });
    const cfFunctions = template.findResources('AWS::CloudFront::Function');
    const viewerRequest = Object.values(cfFunctions).find((resource) => {
      const name = (resource.Properties as { Name?: string } | undefined)?.Name;
      return typeof name === 'string' && name.includes('viewer-request');
    });
    expect(viewerRequest).toBeDefined();
    const kvsAssociations = (
      viewerRequest?.Properties as {
        FunctionConfig?: { KeyValueStoreAssociations?: unknown[] };
      }
    )?.FunctionConfig?.KeyValueStoreAssociations;
    expect(kvsAssociations?.length).toBe(1);
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/site-bucket-name',
      Type: 'String',
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        CacheBehaviors: Match.arrayWith([
          Match.objectLike({ PathPattern: '/api/*' }),
        ]),
      }),
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/cloudfront-distribution-id',
      Type: 'String',
    });
  });
});

describe('DataStack', () => {
  it('creates on-demand single-table with GSIs, PITR, stream, and RETAIN', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'DataDeps', {
      env: { account: config.account, region: config.region },
    });
    const alertsTopic = new Topic(deps, 'Alerts', { enforceSSL: true });
    const data = new DataStack(app, 'Data-prod', {
      env: { account: config.account, region: config.region },
      config,
      alertsTopic,
    });
    applyStandardTags(data, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(data);
    const alarmActions = alertsTopicAlarmActions(alertsTopic);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'gagnechris-prod',
      BillingMode: 'PAY_PER_REQUEST',
      DeletionProtectionEnabled: true,
      StreamSpecification: {
        StreamViewType: 'NEW_AND_OLD_IMAGES',
      },
      PointInTimeRecoverySpecification: {
        PointInTimeRecoveryEnabled: true,
      },
      TimeToLiveSpecification: {
        AttributeName: 'ttl',
        Enabled: true,
      },
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({ IndexName: 'gsi1' }),
        Match.objectLike({ IndexName: 'gsi2' }),
        Match.objectLike({ IndexName: 'gsi3' }),
      ]),
    });
    template.hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/data-table-name',
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/data-table-stream-arn',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-dynamodb-system-errors',
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-dynamodb-throttled-requests',
      AlarmActions: alarmActions,
    });
  });
});

describe('ApiStack', () => {
  it('creates HTTP API with JWT on admin routes and health public', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'ApiDeps', {
      env: { account: config.account, region: config.region },
    });
    const alertsTopic = new Topic(deps, 'Alerts', { enforceSSL: true });
    const certificate = Certificate.fromCertificateArn(
      deps,
      'Cert',
      `arn:aws:acm:us-east-1:${config.account}:certificate/11111111-1111-1111-1111-111111111111`,
    );
    const auth = new AuthStack(app, 'AuthForApi', {
      env: { account: config.account, region: config.region },
      config,
      certificate,
      hostedZone: HostedZone.fromHostedZoneAttributes(app, 'ApiAuthZone', {
        hostedZoneId: 'ZXXXXXXXXXXXX',
        zoneName: 'gagnechris.com',
      }),
    });
    const data = new DataStack(app, 'DataForApi', {
      env: { account: config.account, region: config.region },
      config,
      alertsTopic,
    });
    const zone = HostedZone.fromHostedZoneAttributes(deps, 'EmailZone', {
      hostedZoneId: 'ZXXXXXXXXXXXX',
      zoneName: 'gagnechris.com',
    });
    const email = new EmailStack(app, 'EmailForApi', {
      env: { account: config.account, region: config.region },
      config,
      hostedZone: zone,
    });
    const api = new ApiStack(app, 'Api-prod', {
      env: { account: config.account, region: config.region },
      config,
      userPool: auth.userPool,
      alertsTopic,
      dataTable: data.table,
      notebookMediaBucket: data.notebookMediaBucket,
      emailIdentity: email.emailIdentity,
      notifyEmailIdentity: email.notifyEmailIdentity,
      fromEmail: email.fromEmail,
    });
    applyStandardTags(api, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(api);
    const alarmActions = alertsTopicAlarmActions(alertsTopic);

    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: 'gagnechris-prod',
      ProtocolType: 'HTTP',
      CorsConfiguration: {
        AllowOrigins: ['https://gagnechris.com'],
        AllowHeaders: ['authorization', 'content-type', 'if-match'],
        AllowMethods: Match.arrayWith(['GET', 'OPTIONS']),
        ExposeHeaders: ['etag'],
        MaxAge: 86400,
      },
    });

    const authorizers = template.findResources('AWS::ApiGatewayV2::Authorizer');
    expect(Object.keys(authorizers)).toHaveLength(2);
    expect(JSON.stringify(authorizers)).not.toMatch(
      /DevClient|cognitodevclientid/,
    );
    // API Gateway stores DestinationArn without `:*`; anything else drifts.
    const stages = template.findResources('AWS::ApiGatewayV2::Stage');
    const stage = Object.values(stages)[0];
    const destArn = stage?.Properties?.AccessLogSettings?.DestinationArn;
    expect(destArn).toBeDefined();
    expect(JSON.stringify(destArn)).toContain('log-group');
    expect(JSON.stringify(destArn)).not.toContain(':*');
    expect(JSON.stringify(destArn)).not.toContain('"Arn"');
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
    });

    const expectedJwtRouteKeys = new Set([
      'ANY /api/admin',
      'ANY /api/admin/{proxy+}',
      'ANY /api/notebook',
      'ANY /api/notebook/{proxy+}',
    ]);
    const expectedPublicRouteKeys = new Set([
      'GET /api/health',
      'POST /api/contact',
      'POST /api/resume/download',
    ]);
    const httpRoutes = template.findResources('AWS::ApiGatewayV2::Route');
    const jwtRouteKeys: string[] = [];
    const publicRouteKeys: string[] = [];
    for (const route of Object.values(httpRoutes)) {
      const routeKey = route.Properties?.RouteKey as string;
      const authType = route.Properties?.AuthorizationType as string;
      const path = routeKey.replace(/^(ANY|GET|POST|PUT|PATCH|DELETE)\s+/, '');
      if (authType === 'JWT') {
        jwtRouteKeys.push(routeKey);
        expect(
          expectedJwtRouteKeys.has(routeKey),
          `unexpected JWT route in template: ${routeKey}`,
        ).toBe(true);
      } else {
        publicRouteKeys.push(routeKey);
        expect(
          path === '/api/admin' ||
            path.startsWith('/api/admin/') ||
            path === '/api/notebook' ||
            path.startsWith('/api/notebook/'),
          `unauthenticated route under JWT prefix: ${routeKey}`,
        ).toBe(false);
      }
    }
    expect(jwtRouteKeys.sort()).toEqual([...expectedJwtRouteKeys].sort());
    expect(publicRouteKeys.sort()).toEqual([...expectedPublicRouteKeys].sort());

    const stageResources = template.findResources('AWS::ApiGatewayV2::Stage');
    const stageProps = Object.values(stageResources)[0]?.Properties as {
      RouteSettings?: Record<string, { ThrottlingRateLimit?: number }>;
    };
    expect(
      stageProps?.RouteSettings?.['ANY /api/notebook/{proxy+}']
        ?.ThrottlingRateLimit,
    ).toBe(50);
    expect(
      stageProps?.RouteSettings?.['POST /api/contact']?.ThrottlingRateLimit,
    ).toBe(5);

    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'provided.al2023',
      Architectures: ['arm64'],
      Environment: {
        Variables: Match.objectLike({
          POWERTOOLS_SERVICE_NAME: 'gagnechris-api',
          POWERTOOLS_METRICS_NAMESPACE: 'gagnechris',
        }),
      },
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-go-lambda-errors',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-go-lambda-throttles',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-handler-errors',
      Namespace: 'gagnechris',
      MetricName: 'HandlerError',
      Dimensions: Match.arrayWith([
        Match.objectLike({ Name: 'service', Value: 'gagnechris-api' }),
      ]),
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-data-integrity',
      Namespace: 'gagnechris',
      MetricName: 'DataIntegrityError',
      Dimensions: Match.arrayWith([
        Match.objectLike({ Name: 'service', Value: 'gagnechris-api' }),
      ]),
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-write-conflict-spike',
      Namespace: 'gagnechris',
      MetricName: 'WriteConflict',
      Dimensions: Match.arrayWith([
        Match.objectLike({ Name: 'service', Value: 'gagnechris-api' }),
      ]),
      Statistic: 'Sum',
      Period: 900,
      Threshold: 20,
      EvaluationPeriods: 1,
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-latency-p95',
      Namespace: 'AWS/ApiGateway',
      MetricName: 'Latency',
      ExtendedStatistic: 'p95',
      Period: 300,
      Threshold: 3000,
      EvaluationPeriods: 3,
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-sync-adapter-missing',
      Namespace: 'gagnechris',
      MetricName: 'SyncAdapterMissing',
      Dimensions: Match.arrayWith([
        Match.objectLike({ Name: 'service', Value: 'gagnechris-api' }),
      ]),
      AlarmActions: Match.anyValue(),
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-sync-corrupt-row',
      Namespace: 'gagnechris',
      MetricName: 'SyncCorruptRow',
      Dimensions: Match.arrayWith([
        Match.objectLike({ Name: 'service', Value: 'gagnechris-api' }),
      ]),
      AlarmActions: Match.anyValue(),
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-api-gateway-5xx',
      Namespace: 'AWS/ApiGateway',
      MetricName: '5xx',
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/http-api-id',
    });

    const apiPolicies = Object.values(
      template.findResources('AWS::IAM::Policy'),
    );
    const apiPolicyJson = JSON.stringify(apiPolicies);
    expect(apiPolicyJson).toContain('dynamodb:PutItem');
    expect(apiPolicyJson).toContain('s3:PutObject');
    expect(apiPolicyJson).toContain('/media/*');
    const starDynamo = apiPolicies.some((policy) => {
      const statements = (policy.Properties?.PolicyDocument?.Statement ??
        []) as Array<{
        Action?: string | string[];
        Resource?: string | string[];
        Effect?: string;
      }>;
      return statements.some((s) => {
        if (s.Effect === 'Deny') return false;
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
        return (
          actions.some(
            (a) => typeof a === 'string' && a.startsWith('dynamodb:'),
          ) && resources.includes('*')
        );
      });
    });
    expect(starDynamo).toBe(false);

    const cognitoStatements = apiPolicies.flatMap((policy) =>
      (
        (policy.Properties?.PolicyDocument?.Statement ?? []) as Array<{
          Action?: string | string[];
          Resource?: unknown;
        }>
      ).filter((s) =>
        [s.Action].flat().some((a) => a?.startsWith('cognito-idp:')),
      ),
    );
    expect(cognitoStatements).toHaveLength(1);
    expect([cognitoStatements[0]!.Action].flat().sort()).toEqual(
      [...USER_ADMIN_COGNITO_ACTIONS].sort(),
    );
    expect(JSON.stringify(cognitoStatements[0]!.Resource)).toContain(
      'UserPool',
    );
    expect(cognitoStatements[0]!.Resource).not.toBe('*');
    expect(apiPolicyJson).not.toMatch(/cognito-idp:(Admin)?Delete/);
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({ USER_POOL_ID: Match.anyValue() }),
      },
    });
  });
});

describe('PublisherStack', () => {
  it('wires stream source, S3/CF env via SSM, error alarm, and SSM name', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const deps = new Stack(app, 'PublisherDeps', {
      env: { account: config.account, region: config.region },
    });
    const alertsTopic = new Topic(deps, 'Alerts', { enforceSSL: true });
    const data = new DataStack(app, 'DataForPublisher', {
      env: { account: config.account, region: config.region },
      config,
      alertsTopic,
    });
    const publisher = new PublisherStack(app, 'Publisher-prod', {
      env: { account: config.account, region: config.region },
      config,
      dataTable: data.table,
      alertsTopic,
    });
    applyStandardTags(publisher, config);
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));

    const template = Template.fromStack(publisher);
    const alarmActions = alertsTopicAlarmActions(alertsTopic);
    const rendered = JSON.stringify(template.toJSON());
    expect(rendered).not.toMatch(/ImportValue":"[^"]*Site/);
    expect(rendered).toContain('/gagnechris/prod/site-bucket-name');
    expect(rendered).toContain('/gagnechris/prod/cloudfront-distribution-id');
    expect(rendered).toContain('/gagnechris/prod/blog-slugs-kvs-arn');
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'gagnechris-prod-publisher',
      Runtime: 'nodejs26.x',
      Architectures: ['arm64'],
      Timeout: 60,
      MemorySize: 512,
      Environment: {
        Variables: Match.objectLike({
          DATA_TABLE_NAME: Match.anyValue(),
          SITE_BUCKET_NAME: Match.anyValue(),
          CLOUDFRONT_DISTRIBUTION_ID: Match.anyValue(),
          BLOG_SLUGS_KVS_ARN: Match.anyValue(),
          SITE_APEX_DOMAIN: 'gagnechris.com',
        }),
      },
    });
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      StartingPosition: 'LATEST',
      BatchSize: 10,
      BisectBatchOnFunctionError: true,
      MaximumRetryAttempts: 3,
      FilterCriteria: {
        Filters: Match.anyValue(),
      },
      DestinationConfig: {
        OnFailure: {
          Destination: Match.anyValue(),
        },
      },
    });
    template.resourceCountIs('AWS::SQS::Queue', 1);
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'gagnechris-prod-publisher-stream-failures',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-publisher-lambda-errors',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-publisher-lambda-throttles',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-publisher-stream-dlq-depth',
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-publisher-resume-pdf-errors',
      Namespace: 'gagnechris',
      MetricName: 'ResumePdfError',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-publisher-kvs-sync-failed',
      Namespace: 'gagnechris',
      MetricName: 'KvsSyncFailed',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'gagnechris-prod-publisher-data-integrity',
      Namespace: 'gagnechris',
      MetricName: 'DataIntegrityError',
      Dimensions: Match.arrayWith([
        Match.objectLike({ Name: 'service', Value: 'gagnechris-publisher' }),
      ]),
      AlarmActions: alarmActions,
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/gagnechris/prod/publisher-function-name',
    });

    const esms = template.findResources('AWS::Lambda::EventSourceMapping');
    const queues = template.findResources('AWS::SQS::Queue');
    const esm = Object.values(esms)[0];
    const queueLogicalId = Object.keys(queues)[0];
    expect(queueLogicalId).toBeDefined();
    const onFailureDest = esm?.Properties?.DestinationConfig?.OnFailure
      ?.Destination as { 'Fn::GetAtt'?: string[] } | undefined;
    expect(onFailureDest?.['Fn::GetAtt']?.[0]).toBe(queueLogicalId);

    // CDK's stream ListStreams may use Resource *; table access must not.
    const publisherPolicies = Object.values(
      template.findResources('AWS::IAM::Policy'),
    );
    const publisherPolicyJson = JSON.stringify(publisherPolicies);
    expect(publisherPolicyJson).toContain('dynamodb:GetRecords');
    expect(publisherPolicyJson).toContain('dynamodb:GetItem');
    expect(publisherPolicyJson).not.toContain('dynamodb:PutItem');
    expect(publisherPolicyJson).toContain('s3:PutObject');
    expect(publisherPolicyJson).toContain('cloudfront:CreateInvalidation');
    expect(publisherPolicyJson).toContain('CloudFrontInvalidate');
    expect(publisherPolicyJson).toContain('CloudFrontBlogSlugsKvs');
    const starTableCrud = publisherPolicies.some((policy) => {
      const statements = (policy.Properties?.PolicyDocument?.Statement ??
        []) as Array<{
        Action?: string | string[];
        Resource?: string | string[];
        Effect?: string;
      }>;
      return statements.some((s) => {
        if (s.Effect === 'Deny') return false;
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        const resources = Array.isArray(s.Resource) ? s.Resource : [s.Resource];
        const hasTableCrud = actions.some(
          (a) =>
            a === 'dynamodb:PutItem' ||
            a === 'dynamodb:UpdateItem' ||
            a === 'dynamodb:DeleteItem' ||
            a === 'dynamodb:GetItem' ||
            a === 'dynamodb:Query',
        );
        return hasTableCrud && resources.includes('*');
      });
    });
    expect(starTableCrud).toBe(false);
  });
});

describe('GuardrailsStack GuardDuty', () => {
  it('runs one detector without paid plans for absent services and emails medium and higher findings', () => {
    const app = testApp();
    const config = getEnvironment('prod', testEnv);
    const stack = new GuardrailsStack(app, 'Guardrails-prod', {
      env: { account: config.account, region: config.region },
      config,
    });
    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::GuardDuty::Detector', 1);
    const [detector] = Object.values(
      template.findResources('AWS::GuardDuty::Detector'),
    ) as { Properties: Record<string, unknown> }[];
    expect(detector.Properties.Enable).toBe(true);
    expect(detector.Properties).not.toHaveProperty('Features');

    const featureCalls = Object.values(
      template.findResources('Custom::AWS'),
    ).map((r) => JSON.stringify(r));
    const featureCall = featureCalls.find((c) => c.includes('updateDetector'));
    expect(featureCall).toBeDefined();
    for (const [name, status] of Object.entries({
      S3_DATA_EVENTS: 'ENABLED',
      LAMBDA_NETWORK_LOGS: 'ENABLED',
      EKS_AUDIT_LOGS: 'DISABLED',
      EBS_MALWARE_PROTECTION: 'DISABLED',
      RDS_LOGIN_EVENTS: 'DISABLED',
      RUNTIME_MONITORING: 'DISABLED',
      AI_PROTECTION: 'DISABLED',
      AI_ANALYST: 'DISABLED',
    })) {
      expect(featureCall).toContain(
        `{\\"Name\\":\\"${name}\\",\\"Status\\":\\"${status}\\"}`,
      );
    }
    expect(featureCall).not.toContain('EKS_RUNTIME_MONITORING');

    template.hasResourceProperties('AWS::Events::Rule', {
      EventPattern: {
        source: ['aws.guardduty'],
        'detail-type': ['GuardDuty Finding'],
        detail: { severity: [{ numeric: ['>=', 4] }] },
      },
      Targets: [
        Match.objectLike({
          Arn: { Ref: Match.stringLikeRegexp('^Alerts') },
          InputTransformer: Match.anyValue(),
        }),
      ],
    });
    expect(
      JSON.stringify(template.findResources('AWS::SNS::TopicPolicy')),
    ).toContain('events.amazonaws.com');
  });
});
