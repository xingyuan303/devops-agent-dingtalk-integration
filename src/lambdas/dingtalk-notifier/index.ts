import {
  DingTalkNotifierInput,
  DingTalkNotifierOutput,
  DingTalkMessage,
  DingTalkWebhookCredential,
} from '../../shared/types';
import { ConfigManager } from '../../shared/config-manager';
import { formatDingTalkMessages } from './card-formatter';
import { routeWebhooks } from './webhook-router';
import { sendToMultipleWebhooks, writeToDeadLetter } from './sender';
import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import {
  ResourceGroupsTaggingAPIClient,
  GetResourcesCommand,
} from '@aws-sdk/client-resource-groups-tagging-api';

const configManager = new ConfigManager();
const cloudWatchClient = new CloudWatchClient({});

const METRIC_NAMESPACE = 'CloudWatchAlarmAutoRCA-DingTalk';

async function emitMetrics(sentCount: number, failedCount: number): Promise<void> {
  const timestamp = new Date();
  try {
    await cloudWatchClient.send(
      new PutMetricDataCommand({
        Namespace: METRIC_NAMESPACE,
        MetricData: [
          { MetricName: 'NotificationsSent', Value: sentCount, Unit: 'Count', Timestamp: timestamp },
          { MetricName: 'NotificationsFailed', Value: failedCount, Unit: 'Count', Timestamp: timestamp },
        ],
      })
    );
  } catch (err) {
    console.error('Failed to emit CloudWatch metrics', err);
  }
}

/**
 * Fetch a resource's AWS tags for tag-based webhook routing. Degrades to {}
 * on any failure so routing falls back to namespace rules / catch-all.
 */
async function fetchResourceTags(resourceArn: string): Promise<Record<string, string>> {
  if (!resourceArn) return {};
  const region = resourceArn.split(':')[3] || process.env.AWS_REGION;
  try {
    const client = new ResourceGroupsTaggingAPIClient(region ? { region } : {});
    const res = await client.send(new GetResourcesCommand({ ResourceARNList: [resourceArn] }));
    const tags = res.ResourceTagMappingList?.[0]?.Tags ?? [];
    return Object.fromEntries(tags.map((t) => [t.Key ?? '', t.Value ?? '']));
  } catch (err) {
    console.error(
      JSON.stringify({
        message: 'Failed to fetch resource tags for routing',
        resourceArn,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return {};
  }
}

export const handler = async (event: DingTalkNotifierInput): Promise<DingTalkNotifierOutput> => {
  const { rcaReport, webhookCredentials, notificationType } = event;

  console.log(
    JSON.stringify({
      message: 'DingTalkNotifier invoked',
      reportId: rcaReport.reportId,
      notificationType,
      providedWebhookCount: webhookCredentials.length,
    })
  );

  // Determine target webhook credentials
  let targets: DingTalkWebhookCredential[];

  if (webhookCredentials.length > 0) {
    targets = webhookCredentials;
  } else {
    // Route based on alarm namespace + resource tags + alarmName
    const config = await configManager.getConfig();
    const firstAlarm =
      rcaReport.alarmSummary.alarms.length > 0 ? rcaReport.alarmSummary.alarms[0] : undefined;
    const alarmNamespace = firstAlarm?.namespace ?? '';
    // 仅当有 webhook 按 tag 路由时才调用 Tagging API。
    const needsTags = config.dingtalkWebhooks.some((w) =>
      w.routingRules.some((r) => r.field === 'tag')
    );
    const alarmTags = needsTags ? await fetchResourceTags(firstAlarm?.resource ?? '') : {};
    targets = routeWebhooks(
      alarmNamespace,
      alarmTags,
      config.dingtalkWebhooks,
      firstAlarm?.alarmName ?? ''
    );
  }

  const messages: DingTalkMessage[] = formatDingTalkMessages(rcaReport, notificationType);

  console.log(
    JSON.stringify({
      message: 'DingTalkNotifier sending messages',
      reportId: rcaReport.reportId,
      messageCount: messages.length,
      messageTypes: messages.map((m) => m.msgtype),
      webhookCount: targets.length,
    })
  );

  const sentSet = new Set<string>(targets.map((t) => t.url));
  const failedSet = new Set<string>();
  let totalRetryCount = 0;
  const lastErrorPerUrl = new Map<string, string>();

  for (const message of messages) {
    const result = await sendToMultipleWebhooks(targets, message);
    totalRetryCount += result.totalRetryCount;
    for (const url of result.failedTo) {
      sentSet.delete(url);
      failedSet.add(url);
      lastErrorPerUrl.set(url, `Failed to deliver ${message.msgtype} message after retries`);
    }
  }

  const sentTo = Array.from(sentSet);
  const failedTo = Array.from(failedSet);

  // Dead-letter any failed webhook (keep first message as reference)
  if (failedTo.length > 0 && messages.length > 0) {
    const firstMessage = messages[0];
    for (const failedUrl of failedTo) {
      try {
        await writeToDeadLetter({
          webhookUrl: failedUrl,
          message: firstMessage,
          error: lastErrorPerUrl.get(failedUrl) ?? 'Failed to send notification after retries',
        });
      } catch (dlErr) {
        console.error(
          JSON.stringify({
            message: 'Failed to write dead letter',
            webhookUrl: failedUrl,
            error: dlErr instanceof Error ? dlErr.message : String(dlErr),
          })
        );
      }
    }
  }

  await emitMetrics(sentTo.length, failedTo.length);

  console.log(
    JSON.stringify({
      message: 'DingTalkNotifier completed',
      reportId: rcaReport.reportId,
      notificationType,
      sentTo,
      failedTo,
      retryCount: totalRetryCount,
      messageCount: messages.length,
      success: failedTo.length === 0,
    })
  );

  return {
    success: failedTo.length === 0,
    sentTo,
    failedTo,
    retryCount: totalRetryCount,
  };
};
