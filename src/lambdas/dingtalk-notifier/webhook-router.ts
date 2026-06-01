import {
  DingTalkWebhookConfig,
  DingTalkWebhookCredential,
  WebhookRoutingRule,
} from '../../shared/types';

function matchPattern(value: string, pattern: string, matchType: 'equals' | 'contains' | 'regex'): boolean {
  switch (matchType) {
    case 'equals':
      return value === pattern;
    case 'contains':
      return value.includes(pattern);
    case 'regex':
      try {
        return new RegExp(pattern).test(value);
      } catch {
        return false;
      }
  }
}

function matchesRule(
  rule: WebhookRoutingRule,
  alarmNamespace: string,
  alarmTags: Record<string, string>,
  alarmName: string
): boolean {
  if (rule.field === 'namespace') {
    return matchPattern(alarmNamespace, rule.pattern, rule.match);
  }
  if (rule.field === 'alarmName') {
    return matchPattern(alarmName, rule.pattern, rule.match);
  }
  if (rule.field === 'tag') {
    const separatorIndex = rule.pattern.indexOf('=');
    if (separatorIndex === -1) return false;
    const tagKey = rule.pattern.substring(0, separatorIndex);
    const tagPattern = rule.pattern.substring(separatorIndex + 1);
    const tagValue = alarmTags[tagKey];
    if (tagValue === undefined) return false;
    return matchPattern(tagValue, tagPattern, rule.match);
  }
  return false;
}

function webhookMatches(
  config: DingTalkWebhookConfig,
  alarmNamespace: string,
  alarmTags: Record<string, string>,
  alarmName: string
): boolean {
  // 空 routingRules → catch-all
  if (config.routingRules.length === 0) return true;
  return config.routingRules.some((rule) => matchesRule(rule, alarmNamespace, alarmTags, alarmName));
}

/**
 * 根据告警 namespace + 资源 tag 路由到匹配的钉钉 webhook。
 *
 * 返回 DingTalkWebhookCredential[]（含每个 webhook 的加签 secret），而不是
 * 飞书版那样只返回 URL 数组——因为钉钉发送时每个 webhook 需要用自己的
 * secret 加签。
 *
 * - 无配置 → 返回空数组
 * - 无规则匹配 → 广播到所有配置的 webhook
 * - 有匹配 → 只返回匹配的
 * - 空 routingRules 的 webhook → catch-all（总是匹配）
 */
export function routeWebhooks(
  alarmNamespace: string,
  alarmTags: Record<string, string>,
  webhookConfigs: DingTalkWebhookConfig[],
  alarmName: string = ''
): DingTalkWebhookCredential[] {
  if (webhookConfigs.length === 0) return [];

  const matched = webhookConfigs.filter((c) => webhookMatches(c, alarmNamespace, alarmTags, alarmName));
  const chosen = matched.length > 0 ? matched : webhookConfigs;

  return chosen.map((c) => ({ url: c.url, secret: c.secret }));
}
