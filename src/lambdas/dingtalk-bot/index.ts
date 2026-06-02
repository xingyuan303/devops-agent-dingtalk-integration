/**
 * 钉钉 Bot 对话助手 — Lambda + API Gateway 实现
 *
 * 与飞书版的核心差异（钉钉企业内部应用机器人 HTTP outgoing 模式）：
 *   1. 验签：钉钉在 HTTP header 里带 timestamp + sign，
 *      sign = base64(HMAC-SHA256(appSecret, `${timestamp}\n${appSecret}`))
 *   2. 即时回复：回调 body 里带 sessionWebhook（临时 webhook，~1.5h 有效），
 *      POST markdown 即可回复，无需 access_token。
 *   3. 延迟推送（调查结果几分钟后经 EventBridge 回流）：sessionWebhook 可能已过期，
 *      改用 OpenAPI /v1.0/robot/groupMessages/send（access_token + robotCode +
 *      openConversationId）主动发送。
 *   4. 无交互按钮回调：钉钉 actionCard 按钮是 URL 跳转，HTTP 模式无法回调后端。
 *      因此用关键词直接路由：「改善计划/menu」→ 跑 evaluation；「查看建议」→
 *      列 recommendations；其它 → 问 DevOps Agent。
 *
 * API Gateway 硬超时 29s，DevOps Agent 调用 30s-9min，所以 handler 快速验签 +
 * 去重 + 即时 ack 后，异步自调用（Event invoke）做长任务，立即返回 200。
 */

import {
  DevOpsAgentClient,
  CreateChatCommand,
  SendMessageCommand,
  ListRecommendationsCommand,
  CreateBacklogTaskCommand,
  GetBacklogTaskCommand,
  ListExecutionsCommand,
  ListJournalRecordsCommand,
} from '@aws-sdk/client-devops-agent';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import * as crypto from 'crypto';

// ---------------------------------------------------------------------------
// 环境变量
// ---------------------------------------------------------------------------

const DINGTALK_APP_KEY = (process.env.DINGTALK_APP_KEY ?? '').trim();
const DINGTALK_APP_SECRET = (process.env.DINGTALK_APP_SECRET ?? '').trim();
const AGENT_SPACE_ID = (process.env.AGENT_SPACE_ID ?? '').trim();
const AWS_REGION_NAME = process.env.AWS_REGION ?? 'us-east-1';
// AWS_LAMBDA_FUNCTION_NAME 是 Lambda 运行时自动注入的内置变量，拿到本函数自己的
// 名字用于异步自调用。不用 CDK 注入 SELF_FN_NAME，避免 bot 在自己的 env 里 Ref 自己（自环）。
const SELF_FN_NAME = process.env.AWS_LAMBDA_FUNCTION_NAME ?? '';

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

const devopsClient = new DevOpsAgentClient({ region: AWS_REGION_NAME });
const lambdaClient = new LambdaClient({ region: AWS_REGION_NAME });
const ddbDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: AWS_REGION_NAME }));
const sessions: Map<string, string> = new Map();

interface APIGatewayResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

interface DingTalkCallbackBody {
  msgtype?: string;
  text?: { content?: string };
  conversationId?: string;
  conversationType?: string;
  senderStaffId?: string;
  senderNick?: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  robotCode?: string;
  msgId?: string;
}

// ---------------------------------------------------------------------------
// 签名验证
// ---------------------------------------------------------------------------

function verifySignature(headers: Record<string, string>): boolean {
  if (!DINGTALK_APP_SECRET) {
    console.warn('[verifySignature] DINGTALK_APP_SECRET not set; skipping verification');
    return true;
  }
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers || {})) lower[k.toLowerCase()] = v;
  const timestamp = lower['timestamp'];
  const sign = lower['sign'];
  if (!timestamp || !sign) {
    console.warn('[verifySignature] missing timestamp/sign header');
    return false;
  }
  const expected = crypto
    .createHmac('sha256', DINGTALK_APP_SECRET)
    .update(`${timestamp}\n${DINGTALK_APP_SECRET}`, 'utf8')
    .digest('base64');
  const ok = expected === sign;
  if (!ok) console.warn('[verifySignature] signature mismatch');
  return ok;
}

// ---------------------------------------------------------------------------
// 去重（DDB 原子声明，跨 Lambda 实例）
// ---------------------------------------------------------------------------

async function isDuplicate(eventId: string): Promise<boolean> {
  const tableName = process.env.EVENT_DEDUP_TABLE_NAME;
  if (!tableName || !eventId) return false;
  const ttl = Math.floor(Date.now() / 1000) + 600;
  try {
    await ddbDocClient.send(
      new PutCommand({
        TableName: tableName,
        Item: { eventId, claimedAt: new Date().toISOString(), ttl },
        ConditionExpression: 'attribute_not_exists(eventId)',
      })
    );
    return false;
  } catch (err: any) {
    if (err?.name === 'ConditionalCheckFailedException') return true;
    console.error('isDuplicate failed, treating as not-duplicate:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Chat → Investigation 映射
// ---------------------------------------------------------------------------

export function extractInvestigationTaskIds(text: string): string[] {
  if (!text) return [];
  const pattern =
    /investigation:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;
  const seen = new Set<string>();
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      out.push(m[1]);
    }
  }
  return out;
}

async function putChatInvestigationMapping(
  taskId: string,
  chatId: string,
  description?: string
): Promise<void> {
  const tableName = process.env.CHAT_INVESTIGATION_MAPPING_TABLE_NAME;
  if (!tableName) return;
  try {
    await ddbDocClient.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          taskId,
          chatId,
          createdAt: new Date().toISOString(),
          description,
          source: 'dingtalk_chat',
          ttl: Math.floor(Date.now() / 1000) + 86400,
        },
      })
    );
    console.log(`Mapped chat→investigation: taskId=${taskId} chatId=${chatId}`);
  } catch (err: any) {
    console.error('Failed to write chat→investigation mapping:', err);
  }
}

// ---------------------------------------------------------------------------
// DingTalk access_token（OpenAPI 主动发送用）
// ---------------------------------------------------------------------------

let cachedToken: { value: string; expireAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expireAt > Date.now() + 60000) return cachedToken.value;
  const resp = await fetch('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appKey: DINGTALK_APP_KEY, appSecret: DINGTALK_APP_SECRET }),
  });
  const data = (await resp.json()) as any;
  if (!data.accessToken) throw new Error(`Failed to get accessToken: ${JSON.stringify(data)}`);
  cachedToken = { value: data.accessToken, expireAt: Date.now() + (data.expireIn ?? 7200) * 1000 };
  return cachedToken.value;
}

// ---------------------------------------------------------------------------
// 发送：sessionWebhook（即时）/ OpenAPI（延迟主动）
// ---------------------------------------------------------------------------

const MAX_MD_BYTES = 18000;

async function replyViaSessionWebhook(sessionWebhook: string, title: string, text: string): Promise<void> {
  const resp = await fetch(sessionWebhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text } }),
  });
  const data = (await resp.json()) as any;
  if (data.errcode !== undefined && data.errcode !== 0) {
    console.error('replyViaSessionWebhook failed:', data);
    throw new Error(`sessionWebhook errcode=${data.errcode}`);
  }
}

async function sendToConversation(openConversationId: string, title: string, text: string): Promise<void> {
  const token = await getAccessToken();
  const chunks = chunkMarkdown(text);
  for (let i = 0; i < chunks.length; i++) {
    const body = {
      robotCode: DINGTALK_APP_KEY,
      openConversationId,
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({
        title,
        text: chunks.length > 1 ? `（${i + 1}/${chunks.length}）\n\n${chunks[i]}` : chunks[i],
      }),
    };
    const resp = await fetch('https://api.dingtalk.com/v1.0/robot/groupMessages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      console.error(`sendToConversation failed: ${resp.status} ${errText.substring(0, 300)}`);
    }
  }
}

function chunkMarkdown(text: string, maxBytes = MAX_MD_BYTES): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (Buffer.byteLength(remaining, 'utf8') > maxBytes) {
    let cut = remaining.lastIndexOf('\n\n', Math.floor(maxBytes / 3));
    if (cut < 200) cut = Math.floor(maxBytes / 3);
    chunks.push(remaining.substring(0, cut));
    remaining = remaining.substring(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * 推送回复：优先 sessionWebhook（即时、未过期），失败/过期回退 OpenAPI 主动发送。
 */
async function pushReply(
  chatId: string,
  sessionWebhook: string | undefined,
  title: string,
  text: string
): Promise<void> {
  if (sessionWebhook) {
    try {
      await replyViaSessionWebhook(sessionWebhook, title, text.slice(0, MAX_MD_BYTES));
      return;
    } catch (err) {
      console.warn('sessionWebhook reply failed, falling back to OpenAPI:', err);
    }
  }
  if (chatId) {
    await sendToConversation(chatId, title, text);
  }
}

// ---------------------------------------------------------------------------
// 菜单文案 / 关键词路由
// ---------------------------------------------------------------------------

const MENU_TEXT = `### 🛠 DevOps Agent 运维助手

你可以这样使用我（**@我** 后发送）：

- **改善计划** / \`menu\` — 触发一次改善计划（EVALUATION），分析最近事件并生成改进建议
- **查看建议** — 列出 Agent Space 中已有的改进建议
- **调查 + 问题描述** — 发起一次根因调查（INVESTIGATION），完成后结果自动推回群里
- 直接提问 — 与 DevOps Agent 多轮对话

例如：
> @我 调查 prod-db 最近的连接数飙升
> @我 最近一周有哪些告警？`;

function isMenuTrigger(text: string): boolean {
  const t = text.trim().toLowerCase();
  return ['menu', '菜单', '帮助', 'help'].includes(t);
}

function isEvaluationTrigger(text: string): boolean {
  const t = text.trim().toLowerCase();
  return ['改善计划', '改进建议', 'improvements', 'improvement'].includes(t);
}

function isListRecommendationsTrigger(text: string): boolean {
  const t = text.trim();
  return t === '查看建议' || t === '查看改进建议' || t.toLowerCase() === 'list recommendations';
}

// ---------------------------------------------------------------------------
// DevOps Agent 调用
// ---------------------------------------------------------------------------

async function askDevOpsAgent(chatId: string, query: string): Promise<string> {
  const looksLikeInvestigation =
    /\b(investigate|investigation)\b/i.test(query) || /调查/.test(query) || /根因/.test(query);
  if (looksLikeInvestigation && sessions.has(chatId)) {
    sessions.delete(chatId);
  }

  let executionId = sessions.get(chatId);
  if (!executionId) {
    const createResp = await devopsClient.send(new CreateChatCommand({ agentSpaceId: AGENT_SPACE_ID }));
    executionId = createResp.executionId;
    if (!executionId) return '❌ 创建 DevOps Agent 会话失败';
    sessions.set(chatId, executionId);
  }

  const abortController = new AbortController();
  const ABORT_ALL_MS = 580_000;
  const ABORT_IDLE_MS = 180_000;
  const allTimer = setTimeout(() => abortController.abort(), ABORT_ALL_MS);
  let idleTimer: NodeJS.Timeout | null = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abortController.abort(), ABORT_IDLE_MS);
  };
  resetIdle();

  let aborted = false;
  try {
    const resp = await devopsClient.send(
      new SendMessageCommand({ agentSpaceId: AGENT_SPACE_ID, executionId, content: query }),
      { abortSignal: abortController.signal as any }
    );

    const blocks: Map<number, string[]> = new Map();
    if (resp.events) {
      try {
        // @ts-ignore async iterable
        for await (const event of resp.events) {
          resetIdle();
          if (event.contentBlockDelta) {
            const idx = event.contentBlockDelta.index ?? 0;
            const text = event.contentBlockDelta.delta?.textDelta?.text;
            if (text) {
              if (!blocks.has(idx)) blocks.set(idx, []);
              blocks.get(idx)!.push(text);
            }
          } else if (event.responseFailed) {
            return `❌ DevOps Agent 错误：${event.responseFailed.errorMessage ?? 'unknown'}`;
          }
        }
      } catch (streamErr: any) {
        if (streamErr?.name === 'AbortError' || abortController.signal.aborted) {
          aborted = true;
        } else {
          throw streamErr;
        }
      }
    }

    const fullText = Array.from(blocks.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, arr]) => arr.join(''))
      .join('\n');

    const taskIds = extractInvestigationTaskIds(fullText);
    if (taskIds.length > 0) {
      await Promise.all(taskIds.map((tid) => putChatInvestigationMapping(tid, chatId, query.slice(0, 500))));
    }

    if (!fullText.trim()) {
      return aborted ? '⏱️ DevOps Agent 响应超时，请稍后重试或到控制台查看。' : '（DevOps Agent 未返回内容）';
    }
    return fullText;
  } finally {
    clearTimeout(allTimer);
    if (idleTimer) clearTimeout(idleTimer);
  }
}

async function listRecommendations(taskId?: string): Promise<any[]> {
  const all: any[] = [];
  let nextToken: string | undefined;
  do {
    const resp = await devopsClient.send(
      new ListRecommendationsCommand({ agentSpaceId: AGENT_SPACE_ID, taskId, limit: 50, nextToken })
    );
    if (resp.recommendations) all.push(...resp.recommendations);
    nextToken = resp.nextToken;
  } while (nextToken && all.length < 100);
  return all;
}

function formatRecommendations(recs: any[]): string {
  if (recs.length === 0) return '_当前 Agent Space 中没有改进建议。_';
  const lines = recs.slice(0, 20).map((r, i) => {
    const title = r.title ?? r.summary ?? r.recommendationId ?? `建议 ${i + 1}`;
    const desc = r.description ? `\n   ${String(r.description).slice(0, 300)}` : '';
    return `**${i + 1}. ${title}**${desc}`;
  });
  return lines.join('\n\n');
}

async function triggerEvaluation(): Promise<{ taskId: string; status: string; recommendations: any[] }> {
  const { ListGoalsCommand } = (await import('@aws-sdk/client-devops-agent')) as any;
  const goalsResp: any = await devopsClient.send(new ListGoalsCommand({ agentSpaceId: AGENT_SPACE_ID }));
  const activeGoal = (goalsResp.goals ?? []).find((g: any) => g.status === 'ACTIVE');
  if (!activeGoal?.goalId) {
    throw new Error('Agent Space 中未找到 ACTIVE 状态的 goal，无法发起改善计划');
  }

  const createResp = await devopsClient.send(
    new CreateBacklogTaskCommand({
      agentSpaceId: AGENT_SPACE_ID,
      taskType: 'EVALUATION',
      title: `钉钉 Bot 触发的改善计划 ${new Date().toISOString()}`,
      description: JSON.stringify({ goal_id: activeGoal.goalId }),
      priority: 'MEDIUM',
      clientToken: `dingtalk-bot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    })
  );
  const taskId = createResp.task?.taskId;
  if (!taskId) throw new Error('未能创建 EVALUATION 任务');

  const POLL_INTERVAL_MS = 5000;
  const MAX_WAIT_MS = 150000;
  const startTime = Date.now();
  let currentStatus = createResp.task?.status ?? 'PENDING_TRIAGE';
  while (Date.now() - startTime < MAX_WAIT_MS) {
    if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELED'].includes(currentStatus)) break;
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const getResp = await devopsClient.send(
      new GetBacklogTaskCommand({ agentSpaceId: AGENT_SPACE_ID, taskId })
    );
    currentStatus = getResp.task?.status ?? currentStatus;
  }

  const recommendations = await listRecommendations(taskId);
  return { taskId, status: currentStatus, recommendations };
}

// ---------------------------------------------------------------------------
// 异步后台任务
// ---------------------------------------------------------------------------

async function processMessageInBackground(
  chatId: string,
  sessionWebhook: string,
  text: string
): Promise<void> {
  try {
    const reply = await askDevOpsAgent(chatId, text);
    await pushReply(chatId, sessionWebhook, 'DevOps Agent', reply);
  } catch (err: any) {
    console.error('processMessageInBackground failed:', err);
    await pushReply(chatId, sessionWebhook, 'DevOps Agent', `❌ 处理失败：${err.message}`);
  }
}

async function runEvaluationInBackground(chatId: string, sessionWebhook: string): Promise<void> {
  try {
    const { taskId, status, recommendations } = await triggerEvaluation();
    const header = `### 🚀 改善计划已完成\n任务 ID：\`${taskId}\` · 状态：\`${status}\`\n\n`;
    await pushReply(chatId, sessionWebhook, '改善计划', header + formatRecommendations(recommendations));
  } catch (err: any) {
    console.error('runEvaluationInBackground failed:', err);
    await pushReply(
      chatId,
      sessionWebhook,
      '改善计划',
      `❌ 改善计划启动失败：${err.message}\n\n_提示：改善计划依赖窗口内有已完成的 INVESTIGATION，请先触发一次调查。_`
    );
  }
}

async function listRecommendationsInBackground(chatId: string, sessionWebhook: string): Promise<void> {
  try {
    const recs = await listRecommendations();
    await pushReply(chatId, sessionWebhook, '改进建议', `### 🔍 改进建议\n\n${formatRecommendations(recs)}`);
  } catch (err: any) {
    console.error('listRecommendationsInBackground failed:', err);
    await pushReply(chatId, sessionWebhook, '改进建议', `❌ 拉取改进建议失败：${err.message}`);
  }
}

/**
 * EventBridge → investigation-event-handler 异步触发：把调查/修复结果推回原群。
 * 此时距用户发消息已数分钟，sessionWebhook 多半已失效，直接走 OpenAPI。
 */
async function pushChatInvestigationResultInBackground(args: {
  chatId: string;
  taskId: string;
  executionId?: string;
  status?: string;
  description?: string;
  phase?: 'investigation' | 'mitigation';
}): Promise<void> {
  const { chatId, taskId, executionId: hinted, status, description, phase = 'investigation' } = args;
  const recordType = phase === 'mitigation' ? 'mitigation_summary_md' : 'investigation_summary_md';
  const matchExec = (agentType: string): boolean => {
    const t = agentType.toLowerCase();
    return phase === 'mitigation' ? t.includes('mitigation') : t === 'investigation' || t === 'ops1';
  };

  try {
    let executionId = phase === 'mitigation' ? undefined : hinted;
    if (!executionId) {
      try {
        const execResp: any = await devopsClient.send(
          new ListExecutionsCommand({ agentSpaceId: AGENT_SPACE_ID, taskId })
        );
        const executions = execResp.executions ?? [];
        const matched =
          executions.find((e: any) => matchExec(e.agentType ?? '')) ??
          (phase === 'investigation' ? executions[0] : undefined);
        executionId = matched?.executionId;
      } catch (err: any) {
        console.warn(`ListExecutions failed for task ${taskId}:`, err.message);
      }
    }

    let summaryMd = '';
    if (executionId) {
      try {
        const journalResp: any = await devopsClient.send(
          new ListJournalRecordsCommand({
            agentSpaceId: AGENT_SPACE_ID,
            executionId,
            recordType: recordType as any,
            limit: 50,
          })
        );
        const parts: string[] = [];
        for (const r of journalResp.records ?? []) {
          const c = r.content;
          if (typeof c === 'string') parts.push(c);
          else if (c && typeof c === 'object') {
            if (typeof c.text === 'string') parts.push(c.text);
            else if (typeof c.markdown === 'string') parts.push(c.markdown);
            else if (typeof c.body === 'string') parts.push(c.body);
          }
        }
        summaryMd = parts.join('\n\n');
      } catch (err: any) {
        console.warn(`ListJournalRecords failed for execution ${executionId}:`, err.message);
      }
    }

    const statusLabel =
      phase === 'mitigation'
        ? status === 'COMPLETED' || !status
          ? '🛠️ 修复计划已生成（接续上一条根因分析）'
          : `ℹ️ 修复计划状态：${status}`
        : status === 'COMPLETED' || !status
        ? '✅ 调查任务已完成（来自你在 chat 里发起的调查）'
        : `ℹ️ 调查任务状态：${status}`;

    const descLine = description ? `\n📝 你的请求：${description.slice(0, 200)}` : '';
    const footer =
      phase === 'investigation'
        ? '\n\n⏳ 修复计划正在生成中，几分钟后会单独推送一张修复计划卡片。'
        : '';

    const body = summaryMd
      ? `### ${statusLabel}\n任务 ID：\`${taskId}\`${descLine}\n\n${summaryMd}${footer}`
      : `### ${statusLabel}\n任务 ID：\`${taskId}\`${descLine}\n\n（暂未生成总结，可到 DevOps Agent 控制台查看）${footer}`;

    await sendToConversation(chatId, statusLabel, body);
  } catch (err: any) {
    console.error('pushChatInvestigationResultInBackground failed:', err);
  }
}

// ---------------------------------------------------------------------------
// 异步自调用
// ---------------------------------------------------------------------------

async function invokeSelfAsync(payload: Record<string, unknown>): Promise<void> {
  if (!SELF_FN_NAME) {
    console.error('SELF_FN_NAME not set; cannot dispatch async job');
    return;
  }
  await lambdaClient.send(
    new InvokeCommand({
      FunctionName: SELF_FN_NAME,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify(payload)),
    })
  );
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export const handler = async (event: any): Promise<APIGatewayResponse | { ok: boolean }> => {
  const headers = { 'Content-Type': 'application/json' };

  // 1. 异步任务（Lambda 自调用 / investigation-event-handler 调用）
  if (event && typeof event === 'object' && event.__asyncJob) {
    console.log(`Async job: ${event.__asyncJob} chat=${event.chatId}`);
    if (event.__asyncJob === 'process_message' && event.chatId) {
      await processMessageInBackground(event.chatId, event.sessionWebhook, event.text);
    } else if (event.__asyncJob === 'run_evaluation' && event.chatId) {
      await runEvaluationInBackground(event.chatId, event.sessionWebhook);
    } else if (event.__asyncJob === 'list_recommendations' && event.chatId) {
      await listRecommendationsInBackground(event.chatId, event.sessionWebhook);
    } else if (event.__asyncJob === 'push_chat_investigation_result' && event.chatId && event.taskId) {
      await pushChatInvestigationResultInBackground({
        chatId: event.chatId,
        taskId: event.taskId,
        executionId: event.executionId,
        status: event.status,
        description: event.description,
        phase: event.phase,
      });
    }
    return { ok: true };
  }

  // 2. API Gateway 请求
  let body: DingTalkCallbackBody;
  try {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body ?? '', 'base64').toString()
      : event.body ?? '{}';
    body = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON' }) };
  }

  // 验签
  if (!verifySignature(event.headers ?? {})) {
    return { statusCode: 403, headers, body: JSON.stringify({ error: 'signature verification failed' }) };
  }

  const text = (body.text?.content ?? '').trim();
  const chatId = body.conversationId ?? '';
  const sessionWebhook = body.sessionWebhook ?? '';

  if (!text || !chatId) {
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 去重（msgId）
  if (body.msgId && (await isDuplicate(body.msgId))) {
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true }) };
  }

  // 菜单 / 帮助 → 同步直接回复
  if (isMenuTrigger(text)) {
    return ackResponse(headers, MENU_TEXT);
  }

  // 改善计划 → 异步跑 evaluation
  if (isEvaluationTrigger(text)) {
    await invokeSelfAsync({ __asyncJob: 'run_evaluation', chatId, sessionWebhook });
    return ackResponse(headers, '🚀 已触发改善计划，正在分析最近事件并生成建议（约 30 秒 - 2 分钟）…');
  }

  // 查看建议 → 异步列 recommendations
  if (isListRecommendationsTrigger(text)) {
    await invokeSelfAsync({ __asyncJob: 'list_recommendations', chatId, sessionWebhook });
    return ackResponse(headers, '🔍 正在拉取改进建议…');
  }

  // 其它 → 异步问 DevOps Agent
  await invokeSelfAsync({ __asyncJob: 'process_message', chatId, sessionWebhook, text });
  return ackResponse(headers, '收到，正在思考…');
};

/**
 * 同步 ack：钉钉 HTTP outgoing 支持在响应体里直接返回一条 markdown 消息。
 * 给用户即时反馈"收到，正在处理…"，真正结果由异步任务通过
 * sessionWebhook / OpenAPI 后续推送。
 */
function ackResponse(headers: Record<string, string>, markdownText: string): APIGatewayResponse {
  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      msgtype: 'markdown',
      markdown: { title: 'DevOps Agent', text: markdownText },
    }),
  };
}
