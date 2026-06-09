import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as path from 'path';
import { Construct } from 'constructs';
import { buildWorkflowDefinition, WorkflowLambdas } from '../src/shared/workflow-definition';

export interface CloudwatchAlarmAutoRcaStackProps extends cdk.StackProps {
  /** 钉钉自定义机器人 Webhook URL（告警通知推送用） */
  dingtalkWebhookUrl?: string;
  /** 钉钉自定义机器人 HMAC 加签密钥（机器人启用「加签」时必填） */
  dingtalkWebhookSecret?: string;

  /** 钉钉企业内部应用 App Key（Bot 对话用），不提供则不部署 Bot */
  dingtalkAppKey?: string;
  /** 钉钉企业内部应用 App Secret */
  dingtalkAppSecret?: string;

  /** AWS DevOps Agent Space ID */
  agentSpaceId?: string;

  /** Secrets Manager secret name holding DevOps Agent webhook { url, secret } */
  devopsAgentWebhookSecretName?: string;

  /** 是否部署钉钉 Bot 对话助手（API Gateway + Lambda） */
  deployDingtalkBot?: boolean;
}

export class CloudwatchAlarmAutoRcaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: CloudwatchAlarmAutoRcaStackProps) {
    super(scope, id, props);

    if (!props?.agentSpaceId) {
      throw new Error('agentSpaceId is required. Pass via -c agentSpaceId=xxx or AGENT_SPACE_ID env var');
    }

    // =========================================================================
    // DynamoDB Tables
    // =========================================================================

    const workflowExecutionTable = new dynamodb.Table(this, 'WorkflowExecutionTable', {
      partitionKey: { name: 'executionId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    const alarmGroupTable = new dynamodb.Table(this, 'AlarmGroupTable', {
      partitionKey: { name: 'resourceArn', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'groupId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const deadLetterTable = new dynamodb.Table(this, 'DeadLetterNotificationTable', {
      partitionKey: { name: 'notificationId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Chat → Investigation 映射：把 @Bot 触发的调查任务关联回原钉钉群
    const chatInvestigationMappingTable = new dynamodb.Table(this, 'ChatInvestigationMappingTable', {
      partitionKey: { name: 'taskId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 钉钉 event 去重表（冷启动重试防双发）
    const eventDedupTable = new dynamodb.Table(this, 'EventDedupTable', {
      partitionKey: { name: 'eventId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // 按告警名的每日限频计数表。仅当 SSM config 里 frequencyCap.enabled=true 时
    // 才会被用到；未启用时表始终存在但保持空。按 (alarmName, dayBucket) 计数，
    // TTL 自动过期。
    const frequencyCapTable = new dynamodb.Table(this, 'FrequencyCapTable', {
      partitionKey: { name: 'alarmName', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'dayBucket', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // =========================================================================
    // SSM Parameter Store
    // =========================================================================

    // System configuration parameter — SEEDED ONCE on first deploy and never
    // overwritten by later `cdk deploy`s. Runtime edits (webhook groups,
    // routing rules) via `aws ssm put-parameter` therefore persist forever:
    // onCreate uses Overwrite:false + ignores ParameterAlreadyExists, and there
    // is no onUpdate call, so stack updates never touch the parameter value.
    const configParameterName = '/cloudwatch-alarm-auto-rca-dingtalk/config';
    const configParameterArn = `arn:aws:ssm:${this.region}:${this.account}:parameter${configParameterName}`;

    new cr.AwsCustomResource(this, 'SeedSystemConfig', {
      onCreate: {
        service: 'SSM',
        action: 'putParameter',
        parameters: {
          Name: configParameterName,
          Type: 'String',
          Overwrite: false,
          Value: JSON.stringify({
            version: '1.0.0',
            alarmSelectionMode: 'all',
            selectedAlarmNames: [],
            alarmFilters: [],
            dingtalkWebhooks: props?.dingtalkWebhookUrl
              ? [
                  {
                    url: props.dingtalkWebhookUrl,
                    secret: props.dingtalkWebhookSecret ?? '',
                    name: '默认告警群',
                    routingRules: [],
                  },
                ]
              : [],
            rcaTimeout: 600,
            retryPolicy: { maxRetries: 1, initialDelay: 5, backoffMultiplier: 2 },
            groupingWindow: 120,
            retentionDays: 90,
          }),
        },
        physicalResourceId: cr.PhysicalResourceId.of(configParameterName),
        ignoreErrorCodesMatching: 'ParameterAlreadyExists',
      },
      // No onUpdate / onDelete: the parameter value is owned by runtime, not CFN.
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['ssm:PutParameter'],
          resources: [configParameterArn],
        }),
      ]),
    });

    // =========================================================================
    // Lambda Functions
    // =========================================================================

    const sharedEnv: Record<string, string> = {
      WORKFLOW_EXECUTION_TABLE_NAME: workflowExecutionTable.tableName,
      ALARM_GROUP_TABLE_NAME: alarmGroupTable.tableName,
      DEAD_LETTER_TABLE_NAME: deadLetterTable.tableName,
      CHAT_INVESTIGATION_MAPPING_TABLE_NAME: chatInvestigationMappingTable.tableName,
      FREQUENCY_CAP_TABLE_NAME: frequencyCapTable.tableName,
      SSM_CONFIG_PATH: '/cloudwatch-alarm-auto-rca-dingtalk/config',
    };

    const bundling = { minify: true, sourceMap: false, target: 'node20', externalModules: [] };

    const alarmRouterFn = new nodejs.NodejsFunction(this, 'AlarmRouterFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '..', 'src', 'lambdas', 'alarm-router', 'index.ts'),
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environment: sharedEnv,
      bundling,
      description: 'Parses CloudWatch alarm events, applies selection mode and filter rules',
    });

    const alarmGrouperFn = new nodejs.NodejsFunction(this, 'AlarmGrouperFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '..', 'src', 'lambdas', 'alarm-grouper', 'index.ts'),
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environment: sharedEnv,
      bundling,
      description: 'Groups alarms by resource and time window',
    });

    const rcaAnalyzerFn = new nodejs.NodejsFunction(this, 'RCAAnalyzerFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '..', 'src', 'lambdas', 'rca-analyzer', 'index.ts'),
      handler: 'handler',
      memorySize: 512,
      timeout: cdk.Duration.seconds(60),
      environment: {
        ...sharedEnv,
        AGENT_SPACE_ID: props.agentSpaceId,
        DEVOPS_AGENT_WEBHOOK_SECRET_ID:
          props?.devopsAgentWebhookSecretName ?? 'cloudwatch-alarm-auto-rca-dingtalk/devops-agent-webhook',
      },
      bundling,
      description: 'Triggers AWS DevOps Agent investigation via webhook (waitForTaskToken)',
    });

    const dingtalkNotifierFn = new nodejs.NodejsFunction(this, 'DingTalkNotifierFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '..', 'src', 'lambdas', 'dingtalk-notifier', 'index.ts'),
      handler: 'handler',
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      environment: { ...sharedEnv, AGENT_SPACE_ID: props.agentSpaceId },
      bundling,
      description: 'Formats RCA reports and sends DingTalk notifications (HMAC-signed)',
    });

    const investigationEventHandlerFn = new nodejs.NodejsFunction(this, 'InvestigationEventHandlerFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: path.join(__dirname, '..', 'src', 'lambdas', 'investigation-event-handler', 'index.ts'),
      handler: 'handler',
      memorySize: 512,
      timeout: cdk.Duration.seconds(120),
      environment: {
        ...sharedEnv,
        AGENT_SPACE_ID: props.agentSpaceId,
        DINGTALK_NOTIFIER_FN_NAME: dingtalkNotifierFn.functionName,
      },
      bundling,
      description:
        'Handles aws.aidevops Investigation*/Mitigation* events: wakes up SFN, triggers mitigation, dispatches phase-2 card',
    });

    // =========================================================================
    // IAM Permissions
    // =========================================================================

    const configReadPolicy = new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [configParameterArn],
    });
    alarmRouterFn.addToRolePolicy(configReadPolicy);
    alarmGrouperFn.addToRolePolicy(configReadPolicy);
    rcaAnalyzerFn.addToRolePolicy(configReadPolicy);
    dingtalkNotifierFn.addToRolePolicy(configReadPolicy);
    investigationEventHandlerFn.addToRolePolicy(configReadPolicy);

    alarmGroupTable.grantReadWriteData(alarmGrouperFn);
    workflowExecutionTable.grantReadWriteData(alarmRouterFn);
    // 按告警名每日限频计数（原子自增）
    frequencyCapTable.grantReadWriteData(alarmRouterFn);
    workflowExecutionTable.grantReadWriteData(rcaAnalyzerFn);
    workflowExecutionTable.grantReadWriteData(investigationEventHandlerFn);
    deadLetterTable.grantWriteData(dingtalkNotifierFn);
    chatInvestigationMappingTable.grantReadData(investigationEventHandlerFn);

    const metricsPolicy = new iam.PolicyStatement({
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': 'CloudWatchAlarmAutoRCA-DingTalk' } },
    });
    [alarmRouterFn, alarmGrouperFn, rcaAnalyzerFn, dingtalkNotifierFn, investigationEventHandlerFn].forEach((fn) =>
      fn.addToRolePolicy(metricsPolicy)
    );

    // Resource Groups Tagging API — tag-based webhook routing (DingTalkNotifier)
    // and tag-based alarm filtering (AlarmRouter). tag:GetResources has no
    // resource-level scoping; each Lambda only calls it when a tag rule exists.
    const tagReadPolicy = new iam.PolicyStatement({ actions: ['tag:GetResources'], resources: ['*'] });
    dingtalkNotifierFn.addToRolePolicy(tagReadPolicy);
    alarmRouterFn.addToRolePolicy(tagReadPolicy);

    const webhookSecretName =
      props?.devopsAgentWebhookSecretName ?? 'cloudwatch-alarm-auto-rca-dingtalk/devops-agent-webhook';
    const webhookSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'DevOpsAgentWebhookSecret',
      webhookSecretName
    );
    webhookSecret.grantRead(rcaAnalyzerFn);

    investigationEventHandlerFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'aidevops:ListJournalRecords',
          'aidevops:GetBacklogTask',
          'aidevops:UpdateBacklogTask',
          'aidevops:ListExecutions',
          'aidevops:GetAgentSpace',
        ],
        resources: ['*'],
      })
    );

    dingtalkNotifierFn.grantInvoke(investigationEventHandlerFn);

    const sfnCallbackPolicy = new iam.PolicyStatement({
      actions: ['states:SendTaskSuccess', 'states:SendTaskFailure', 'states:SendTaskHeartbeat'],
      resources: ['*'],
    });
    rcaAnalyzerFn.addToRolePolicy(sfnCallbackPolicy);
    investigationEventHandlerFn.addToRolePolicy(sfnCallbackPolicy);

    // =========================================================================
    // Step Functions Workflow
    // =========================================================================

    const workflowLambdas: WorkflowLambdas = {
      alarmRouter: alarmRouterFn,
      alarmGrouper: alarmGrouperFn,
      rcaAnalyzer: rcaAnalyzerFn,
      dingtalkNotifier: dingtalkNotifierFn,
    };

    const stateMachine = buildWorkflowDefinition(this, workflowLambdas);

    alarmRouterFn.grantInvoke(stateMachine);
    alarmGrouperFn.grantInvoke(stateMachine);
    rcaAnalyzerFn.grantInvoke(stateMachine);
    dingtalkNotifierFn.grantInvoke(stateMachine);
    workflowExecutionTable.grantReadWriteData(stateMachine);

    // =========================================================================
    // EventBridge Rules
    // =========================================================================

    const alarmRule = new events.Rule(this, 'CloudWatchAlarmRule', {
      eventPattern: {
        source: ['aws.cloudwatch'],
        detailType: ['CloudWatch Alarm State Change'],
        detail: { state: { value: ['ALARM'] } },
      },
      description: 'Captures CloudWatch alarm state changes to ALARM and triggers RCA workflow',
    });
    alarmRule.addTarget(new targets.SfnStateMachine(stateMachine));

    const investigationRule = new events.Rule(this, 'DevOpsAgentInvestigationRule', {
      eventPattern: {
        source: ['aws.aidevops'],
        detailType: [
          'Investigation Completed',
          'Investigation Failed',
          'Investigation Timed Out',
          'Investigation Cancelled',
          'Investigation Skipped',
          'Mitigation Completed',
          'Mitigation Failed',
          'Mitigation Timed Out',
          'Mitigation Cancelled',
        ],
        // Scope to THIS stack's agent space so another stack sharing the
        // aws.aidevops event source doesn't cross-trigger this handler.
        detail: { metadata: { agent_space_id: [props.agentSpaceId] } },
      },
      description:
        'Captures terminal DevOps Agent investigation/mitigation events for this agent space. Phase 1 wakes SFN; phase 2 dispatches follow-up DingTalk card.',
    });
    investigationRule.addTarget(new targets.LambdaFunction(investigationEventHandlerFn));

    // =========================================================================
    // CloudWatch Alarms
    // =========================================================================

    const metricNamespace = 'CloudWatchAlarmAutoRCA-DingTalk';

    new cloudwatch.Alarm(this, 'WorkflowFailureAlarm', {
      metric: new cloudwatch.Metric({
        namespace: metricNamespace,
        metricName: 'RCAAnalysesFailed',
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 3,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      alarmDescription: 'RCA analysis failures exceed threshold',
    });

    new cloudwatch.Alarm(this, 'NotificationFailureAlarm', {
      metric: new cloudwatch.Metric({
        namespace: metricNamespace,
        metricName: 'NotificationsFailed',
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 5,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      alarmDescription: 'DingTalk notification failures exceed threshold',
    });

    // =========================================================================
    // DingTalk Bot 对话助手 (Lambda + API Gateway)
    // =========================================================================

    const shouldDeployBot =
      props?.deployDingtalkBot !== false && !!props?.dingtalkAppKey && !!props?.dingtalkAppSecret;

    if (shouldDeployBot) {
      const dingtalkBotFn = new nodejs.NodejsFunction(this, 'DingTalkBotFunction', {
        runtime: lambda.Runtime.NODEJS_20_X,
        entry: path.join(__dirname, '..', 'src', 'lambdas', 'dingtalk-bot', 'index.ts'),
        handler: 'handler',
        memorySize: 512,
        timeout: cdk.Duration.seconds(600),
        environment: {
          DINGTALK_APP_KEY: props!.dingtalkAppKey!,
          DINGTALK_APP_SECRET: props!.dingtalkAppSecret!,
          AGENT_SPACE_ID: props.agentSpaceId,
          CHAT_INVESTIGATION_MAPPING_TABLE_NAME: chatInvestigationMappingTable.tableName,
          EVENT_DEDUP_TABLE_NAME: eventDedupTable.tableName,
          // 不传 SELF_FN_NAME：bot 自调用时用运行时内置变量 AWS_LAMBDA_FUNCTION_NAME
          // 拿自己的名字，避免 CDK 把 bot.functionName 注入自己的 env 形成自环。
        },
        bundling,
        description: 'DingTalk Bot - receives @-messages via HTTP callback, calls DevOps Agent',
      });

      chatInvestigationMappingTable.grantReadWriteData(dingtalkBotFn);
      eventDedupTable.grantReadWriteData(dingtalkBotFn);

      // investigation-event-handler fallback：找不到 SFN pending 时反调 bot 推回原 chat。
      // handler→bot 是单向引用，安全（bot 不反向引用 handler，不成环）。
      investigationEventHandlerFn.addEnvironment('DINGTALK_BOT_FN_NAME', dingtalkBotFn.functionName);
      dingtalkBotFn.grantInvoke(investigationEventHandlerFn);

      dingtalkBotFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            'aidevops:CreateChat',
            'aidevops:SendMessage',
            'aidevops:GetAgentSpace',
            'aidevops:ListAgentSpaces',
            'aidevops:ListChats',
            'aidevops:ListRecommendations',
            'aidevops:GetRecommendation',
            'aidevops:CreateBacklogTask',
            'aidevops:GetBacklogTask',
            'aidevops:ListBacklogTasks',
            'aidevops:ListGoals',
            'aidevops:ListExecutions',
            'aidevops:ListJournalRecords',
            'aidevops:GetExecution',
          ],
          resources: ['*'],
        })
      );

      // 自调用权限（异步后台任务）
      dingtalkBotFn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['lambda:InvokeFunction'],
          resources: [`arn:aws:lambda:${this.region}:${this.account}:function:*DingTalkBot*`],
        })
      );

      const api = new apigateway.RestApi(this, 'DingTalkBotApi', {
        restApiName: 'DingTalkBotWebhook',
        description: 'Receives DingTalk @-message callbacks for DevOps Agent Bot',
      });
      api.root.addResource('webhook').addMethod('POST', new apigateway.LambdaIntegration(dingtalkBotFn));

      new cdk.CfnOutput(this, 'DingTalkBotWebhookUrl', {
        value: `${api.url}webhook`,
        description: 'DingTalk Bot Webhook URL - paste into DingTalk app robot 消息接收地址',
      });
    }

    // =========================================================================
    // Outputs
    // =========================================================================

    new cdk.CfnOutput(this, 'StateMachineArn', {
      value: stateMachine.stateMachineArn,
      description: 'Step Functions State Machine ARN',
    });
    new cdk.CfnOutput(this, 'WorkflowExecutionTableName', {
      value: workflowExecutionTable.tableName,
      description: 'DynamoDB Workflow Execution Table',
    });
    new cdk.CfnOutput(this, 'AlarmGroupTableName', {
      value: alarmGroupTable.tableName,
      description: 'DynamoDB Alarm Group Table',
    });
  }
}
