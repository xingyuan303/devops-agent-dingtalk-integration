import {
  RCAReport,
  DingTalkActionCardMessage,
  DingTalkMarkdownMessage,
  DingTalkMessage,
} from '../../shared/types';

/**
 * Notification type for the DingTalk card.
 */
export type NotificationType = 'rca_complete' | 'rca_timeout' | 'rca_partial';

/**
 * 判断这条 RCAReport 是不是 phase-2 "纯 mitigation" 报告。
 * 优先看显式标记 reportPhase；兜底用旧启发式。
 */
export function isMitigationOnlyReport(report: RCAReport): boolean {
  if (report.reportPhase === 'mitigation') return true;
  if (report.reportPhase === 'investigation') return false;
  const hasMitigation = !!report.mitigationPlan && report.mitigationPlan.length > 0;
  const noRootCauses = !report.rootCauses || report.rootCauses.length === 0;
  const noFindings = !report.keyFindings || report.keyFindings.length === 0;
  return hasMitigation && noRootCauses && noFindings;
}

/**
 * 钉钉单条消息总体上限约 20KB（实测）。这里留足缓冲，超出则拆成多条 markdown 消息。
 */
const MAX_CARD_TEXT = 18000;
/** 单条 fallback markdown 消息的最大字符数。 */
const MAX_TEXT_MESSAGE = 4000;

// -----------------------------------------------------------------------------
// 标题（钉钉 markdown 无 header 配色概念，用 emoji + 文字表达状态）
// -----------------------------------------------------------------------------

function getCardTitle(report: RCAReport, notificationType: NotificationType): string {
  if (isMitigationOnlyReport(report)) {
    if (notificationType === 'rca_complete') return '🛠️ CloudWatch 告警修复计划已生成';
    if (notificationType === 'rca_timeout') return '⏱️ 修复计划生成超时';
    return '⚠️ 修复计划生成部分完成';
  }
  switch (notificationType) {
    case 'rca_complete':
      return '🔍 CloudWatch 告警根因分析完成';
    case 'rca_timeout':
      return '⏱️ CloudWatch 告警根因分析超时';
    case 'rca_partial':
      return '⚠️ CloudWatch 告警根因分析部分完成';
  }
}

// -----------------------------------------------------------------------------
// 链接：DevOps Agent 控制台 dashboard（与飞书版保持一致，只能落到列表页）
// -----------------------------------------------------------------------------

function buildReportUrl(): { label: string; url: string } {
  const agentSpaceId = process.env.AGENT_SPACE_ID;
  if (agentSpaceId) {
    return {
      label: '在 DevOps Agent 中查看调查列表',
      url: `https://${agentSpaceId}.aidevops.global.app.aws/dashboard`,
    };
  }
  const region = process.env.AWS_REGION ?? 'us-east-1';
  return {
    label: '查看 CloudWatch 告警',
    url: `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#alarmsV2:`,
  };
}

// -----------------------------------------------------------------------------
// 文本清洗
// -----------------------------------------------------------------------------

/**
 * 钉钉 markdown 不支持表格。把 markdown 表格行转成纯文本（"col1 col2 col3"），
 * 跳过分隔行（|---|---|）。其余 markdown（标题/加粗/列表/链接）钉钉原生支持，
 * 无需转换——这是相对飞书 lark_md 的最大简化。
 */
function sanitizeAgentText(s: string): string {
  const lines = s.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    // 表格分隔行 |---|:--:|---| → 丢弃
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue;
    // 表格数据行 | a | b | c | → 转成 "a  b  c"
    if (/^\|.+\|$/.test(trimmed)) {
      const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
      out.push(cells.join('  '));
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// -----------------------------------------------------------------------------
// 各章节渲染（输出标准 markdown 字符串）
// -----------------------------------------------------------------------------

function alarmsSection(report: RCAReport): string {
  const lines = report.alarmSummary.alarms.map((a) => {
    const value = Number.isFinite(a.currentValue) ? a.currentValue : '?';
    const threshold = Number.isFinite(a.threshold) ? a.threshold : '?';
    return `- **${a.alarmName}**（${a.namespace}/${a.metricName}） 当前值 ${value} / 阈值 ${threshold}`;
  });
  return `#### 📋 告警概要\n${lines.join('\n')}\n\n> 首次告警：${report.alarmSummary.firstAlarmTime}\n> 最近告警：${report.alarmSummary.lastAlarmTime}`;
}

function affectedResourcesLine(report: RCAReport): string {
  const resources =
    report.rootCause.affectedResources.length > 0
      ? report.rootCause.affectedResources.map((r) => `- \`${r}\``).join('\n')
      : '- 未识别';
  return `#### 🎯 受影响资源\n${resources}`;
}

function investigationTimelineSection(report: RCAReport): string {
  const parts: string[] = ['#### 🕐 Investigation timeline（调查过程）'];

  if (report.impact && report.impact.trim()) {
    parts.push(`**💥 Impact（业务影响）**\n\n${sanitizeAgentText(report.impact.trim())}`);
  }

  const findings: string[] = [];
  if (report.keyFindings && report.keyFindings.length > 0) {
    findings.push(...report.keyFindings.map((f) => `- ${sanitizeAgentText(f)}`));
  } else if (report.investigation.timeline.length > 0) {
    findings.push(
      ...report.investigation.timeline.map(
        (t) => `- [${t.timestamp}] **${t.action}**：${sanitizeAgentText(t.finding)}`
      )
    );
  }
  if (findings.length > 0) {
    parts.push(`**🔑 Key findings（关键发现）**\n\n${findings.join('\n')}`);
  }

  const hyps: string[] = [];
  if (report.hypothesesDetailed && report.hypothesesDetailed.length > 0) {
    for (const h of report.hypothesesDetailed) {
      const icon = h.supported ? '✅ 成立' : '❌ 不成立';
      const reasoning = h.reasoning ? ` — ${sanitizeAgentText(h.reasoning)}` : '';
      hyps.push(`- ${icon}：${sanitizeAgentText(h.hypothesis)}${reasoning}`);
    }
  } else if (report.investigation.hypothesesExplored.length > 0) {
    hyps.push(...report.investigation.hypothesesExplored.map((h) => `- ${sanitizeAgentText(h)}`));
  }
  if (hyps.length > 0) {
    parts.push(`**🧪 Hypotheses（探索过的假设）**\n\n${hyps.join('\n')}`);
  }

  if (report.investigation.dataSourcesConsulted.length > 0) {
    parts.push(
      `**📚 Data sources（数据源）**\n\n${report.investigation.dataSourcesConsulted
        .map((s) => `- ${s}`)
        .join('\n')}`
    );
  }

  return parts.join('\n\n');
}

function rootCauseSection(report: RCAReport): string {
  const parts: string[] = ['#### 🎯 Root cause（根因）'];

  if (report.rootCauses && report.rootCauses.length > 0) {
    const blocks = report.rootCauses.map((rc, i) => {
      const detail = rc.details ? `\n\n${sanitizeAgentText(rc.details)}` : '';
      const evidence = rc.evidence ? `\n\n_证据：_ ${sanitizeAgentText(rc.evidence)}` : '';
      return `**${i + 1}. ${sanitizeAgentText(rc.summary)}**${detail}${evidence}`;
    });
    parts.push(blocks.join('\n\n'));
  } else {
    const detail = report.rootCause.details ? `\n\n${sanitizeAgentText(report.rootCause.details)}` : '';
    parts.push(`${sanitizeAgentText(report.rootCause.summary)}${detail}`);
  }

  const meta: string[] = [];
  if (report.rootCause.category && report.rootCause.category !== 'unknown') {
    meta.push(`类别：\`${report.rootCause.category}\``);
  }
  meta.push(`置信度：\`${report.rootCause.confidence}\``);
  parts.push(meta.join(' · '));

  parts.push(affectedResourcesLine(report));

  return parts.join('\n\n');
}

function mitigationPlanSection(report: RCAReport): string {
  const parts: string[] = ['#### 🛠️ Mitigation plan（修复计划）'];

  const hasStructuredPlan = !!report.mitigationPlan && report.mitigationPlan.length > 0;
  const hasFallbackSteps = report.remediation.steps.length > 0;
  const hasFallbackImmediate =
    !!report.remediation.immediateMitigation &&
    !report.remediation.immediateMitigation.includes('正在生成');
  const isMitigationCard = report.reportPhase === 'mitigation';
  const hasRawMarkdown = !!report.agentRawText && report.agentRawText.trim().length > 0;

  if (!isMitigationCard && !hasStructuredPlan && !hasFallbackSteps && !hasFallbackImmediate) {
    parts.push(
      '_⏳ DevOps Agent 已自动触发修复计划生成，**完成后会作为第二条钉钉卡片单独推送**（约 1-3 分钟）。_'
    );
    parts.push('_如需立即查看，可前往 DevOps Agent 控制台 → Incidents → 当前调查 → Mitigation plan tab。_');
    return parts.join('\n\n');
  }

  if (hasStructuredPlan) {
    const blocks = report.mitigationPlan!.map((m, i) => {
      const lines: string[] = [`**${i + 1}. ${sanitizeAgentText(m.step)}**`];
      if (m.command) {
        lines.push('\n```\n' + m.command + '\n```');
      }
      if (m.rollback) {
        lines.push(`_回滚方案：_ ${sanitizeAgentText(m.rollback)}`);
      }
      return lines.join('\n');
    });
    parts.push(blocks.join('\n\n'));
  } else if (hasFallbackSteps) {
    parts.push(report.remediation.steps.map((s, i) => `**${i + 1}.** ${sanitizeAgentText(s)}`).join('\n'));
  } else if (hasFallbackImmediate) {
    parts.push(sanitizeAgentText(report.remediation.immediateMitigation));
  } else if (isMitigationCard && hasRawMarkdown) {
    // mitigation 卡片但没解析出结构化步骤（散文形态）：原样展示
    parts.push(sanitizeAgentText(report.agentRawText!.trim()));
  } else if (isMitigationCard) {
    parts.push('_DevOps Agent 未输出可解析的修复计划文本。_');
  }

  const extras: string[] = [];
  if (
    report.remediation.immediateMitigation &&
    !report.remediation.immediateMitigation.includes('正在生成') &&
    !hasStructuredPlan
  ) {
    extras.push(`**立即缓解：** ${sanitizeAgentText(report.remediation.immediateMitigation)}`);
  }
  if (report.remediation.longTermFix) {
    extras.push(`**长期修复：** ${sanitizeAgentText(report.remediation.longTermFix)}`);
  }
  if (report.remediation.rollbackPlan) {
    extras.push(`**回滚预案：** ${sanitizeAgentText(report.remediation.rollbackPlan)}`);
  }
  if (extras.length > 0) {
    parts.push(extras.join('\n'));
  }

  return parts.join('\n\n');
}

function statusBanner(notificationType: NotificationType): string | null {
  if (notificationType === 'rca_timeout') {
    return '> ⏱️ 状态：根因分析超时，以下是已收集的部分信息。';
  }
  if (notificationType === 'rca_partial') {
    return '> ⚠️ 状态：根因分析部分完成，部分数据源不可用。';
  }
  return null;
}

// -----------------------------------------------------------------------------
// markdown body 组装
// -----------------------------------------------------------------------------

function buildMarkdownBody(report: RCAReport, notificationType: NotificationType): string {
  const sections: Array<string | null> = isMitigationOnlyReport(report)
    ? [statusBanner(notificationType), alarmsSection(report), mitigationPlanSection(report)]
    : [
        statusBanner(notificationType),
        alarmsSection(report),
        investigationTimelineSection(report),
        rootCauseSection(report),
        mitigationPlanSection(report),
      ];

  const title = getCardTitle(report, notificationType);
  const body = sections.filter((s): s is string => !!s).join('\n\n');
  return `### ${title}\n\n${body}`;
}

// -----------------------------------------------------------------------------
// 公共入口
// -----------------------------------------------------------------------------

/**
 * 把 RCAReport 渲染成钉钉消息序列。
 * - 内容在限制内 → 单条 actionCard（带"查看调查列表"按钮）
 * - 超长 → 一条 actionCard（精简 + 按钮）+ 多条 markdown 消息承载完整内容
 */
export function formatDingTalkMessages(
  report: RCAReport,
  notificationType: NotificationType
): DingTalkMessage[] {
  const title = getCardTitle(report, notificationType);
  const body = buildMarkdownBody(report, notificationType);
  const link = buildReportUrl();

  if (body.length <= MAX_CARD_TEXT) {
    const card: DingTalkActionCardMessage = {
      msgtype: 'actionCard',
      actionCard: {
        title,
        text: body,
        btnOrientation: '0',
        singleTitle: link.label,
        singleURL: link.url,
      },
    };
    return [card];
  }

  // 超长：精简 actionCard + 多条 markdown 文本消息
  const summaryCard: DingTalkActionCardMessage = {
    msgtype: 'actionCard',
    actionCard: {
      title,
      text: `### ${title}\n\n**${sanitizeAgentText(report.rootCause.summary)}**\n\n_完整内容因长度限制改为下方消息分段发送。_`,
      btnOrientation: '0',
      singleTitle: link.label,
      singleURL: link.url,
    },
  };

  const textMessages = splitIntoMarkdownMessages(title, body);
  return [summaryCard, ...textMessages];
}

/**
 * 把长 markdown body 切成多条钉钉 markdown 消息（每条 <= MAX_TEXT_MESSAGE）。
 * 尽量在段落边界切分。
 */
export function splitIntoMarkdownMessages(
  title: string,
  body: string
): DingTalkMarkdownMessage[] {
  if (body.length <= MAX_TEXT_MESSAGE) {
    return [{ msgtype: 'markdown', markdown: { title, text: body } }];
  }
  const chunks: string[] = [];
  let remaining = body;
  while (remaining.length > MAX_TEXT_MESSAGE) {
    let cut = remaining.lastIndexOf('\n\n', MAX_TEXT_MESSAGE);
    if (cut < MAX_TEXT_MESSAGE / 2) cut = remaining.lastIndexOf('\n', MAX_TEXT_MESSAGE);
    if (cut < MAX_TEXT_MESSAGE / 2) cut = MAX_TEXT_MESSAGE;
    chunks.push(remaining.substring(0, cut));
    remaining = remaining.substring(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks.map((c, i) => ({
    msgtype: 'markdown' as const,
    markdown: {
      title,
      text: chunks.length > 1 ? `（${i + 1}/${chunks.length}）\n\n${c}` : c,
    },
  }));
}
