#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { CloudwatchAlarmAutoRcaStack } from '../lib/cloudwatch-alarm-auto-rca-stack';
import { AlarmForwarderStack } from '../lib/alarm-forwarder-stack';

const app = new cdk.App();

// Agent Space + 主 RCA 管道所在区域。aws.aidevops 调查回流事件也落在这里，
// 因此 InvestigationEventHandler / 钉钉通知必须在这个区域。
const PRIMARY_REGION = 'us-east-1';
// 其余有告警、但不部署主管道的区域。这些区域的 CloudWatch 告警会被跨区域
// 转发到 PRIMARY_REGION 的默认事件总线，由主栈的 CloudWatchAlarmRule 接住。
const REMOTE_ALARM_REGIONS = ['us-west-2', 'us-east-2'];

new CloudwatchAlarmAutoRcaStack(app, 'CloudwatchAlarmAutoRcaDingtalkStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: PRIMARY_REGION, // 固定到 Agent Space 区域，避免与 CLI 默认区域不一致
  },

  // ── DingTalk webhook (custom robot) for alarm notifications ─────────────
  // Required. Get from DingTalk group → Settings → Group Robots → Add
  // Custom Robot → enable HMAC signing → copy Webhook URL.
  dingtalkWebhookUrl: app.node.tryGetContext('dingtalkWebhookUrl') || process.env.DINGTALK_WEBHOOK_URL,
  // Required if HMAC signing enabled on the custom robot.
  dingtalkWebhookSecret: app.node.tryGetContext('dingtalkWebhookSecret') || process.env.DINGTALK_WEBHOOK_SECRET,

  // ── DingTalk enterprise app (for bot conversation, optional) ─────────────
  // Get from DingTalk Open Platform → 企业内部应用 → 凭证与基础信息.
  // HTTP outgoing 回调验签用同一个 appSecret（sign = base64(HMAC-SHA256(
  // appSecret, `${timestamp}\n${appSecret}`))），无需单独的事件 token。
  dingtalkAppKey: app.node.tryGetContext('dingtalkAppKey') || process.env.DINGTALK_APP_KEY,
  dingtalkAppSecret: app.node.tryGetContext('dingtalkAppSecret') || process.env.DINGTALK_APP_SECRET,

  // ── DevOps Agent ─────────────────────────────────────────────────────────
  agentSpaceId: app.node.tryGetContext('agentSpaceId') || process.env.AGENT_SPACE_ID,
  devopsAgentWebhookSecretName: app.node.tryGetContext('devopsAgentWebhookSecretName') ||
    'cloudwatch-alarm-auto-rca-dingtalk/devops-agent-webhook',

  // ── Feature flags ────────────────────────────────────────────────────────
  // Disable bot deployment if you only need alarm push (saves cost).
  deployDingtalkBot: app.node.tryGetContext('deployDingtalkBot') !== 'false',
});

// ── Cross-region alarm forwarding ──────────────────────────────────────────
// 为每个远端区域部署一个轻量转发栈：把本区域的 CloudWatch ALARM 事件转发到
// PRIMARY_REGION 的默认事件总线。主栈（部署在 PRIMARY_REGION）的
// CloudWatchAlarmRule 会接住这些转发事件，无需其它改动。
for (const region of REMOTE_ALARM_REGIONS) {
  new AlarmForwarderStack(app, `AlarmForwarder-${region}`, {
    env: {
      account: process.env.CDK_DEFAULT_ACCOUNT,
      region,
    },
    destinationRegion: PRIMARY_REGION,
  });
}
