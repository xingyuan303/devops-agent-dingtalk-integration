import { DingTalkMessage, DingTalkWebhookCredential } from '../../shared/types';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import * as crypto from 'crypto';

// -----------------------------------------------------------------------------
// Interfaces
// -----------------------------------------------------------------------------

export interface SenderOptions {
  maxRetries?: number; // default 3
  retryIntervalMs?: number; // default 5000
}

export interface SendResult {
  success: boolean;
  webhookUrl: string;
  retryCount: number;
  error?: string;
}

export interface BatchSendResult {
  sentTo: string[];
  failedTo: string[];
  totalRetryCount: number;
}

export interface FailedNotification {
  webhookUrl: string;
  message: DingTalkMessage;
  error: string;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_INTERVAL_MS = 5000;

// -----------------------------------------------------------------------------
// DynamoDB Client (lazy)
// -----------------------------------------------------------------------------

let ddbDocClient: DynamoDBDocumentClient | undefined;

function getDynamoDBClient(): DynamoDBDocumentClient {
  if (!ddbDocClient) {
    ddbDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }
  return ddbDocClient;
}

export function setDynamoDBClient(client: DynamoDBDocumentClient): void {
  ddbDocClient = client;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// -----------------------------------------------------------------------------
// DingTalk HMAC signing
// -----------------------------------------------------------------------------

/**
 * 钉钉自定义机器人「加签」安全设置：
 *   sign = base64( HMAC-SHA256(secret, `${timestamp}\n${secret}`) )
 * 然后把 timestamp 和 urlencode(sign) 作为 query 参数拼到 webhook URL 上。
 *
 * 注意与 DevOps Agent webhook 的区别：
 *   - DevOps Agent: HMAC 输入是 `${timestamp}:${payload}`，放 header
 *   - DingTalk:     HMAC 输入是 `${timestamp}\n${secret}`，放 URL query
 */
export function signWebhookUrl(baseUrl: string, secret: string, timestamp: number): string {
  const stringToSign = `${timestamp}\n${secret}`;
  const sign = crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
}

/**
 * 给一个凭据生成最终请求 URL：有 secret 就加签，没有就原样返回。
 */
function buildRequestUrl(cred: DingTalkWebhookCredential): string {
  if (cred.secret && cred.secret.trim()) {
    return signWebhookUrl(cred.url, cred.secret.trim(), Date.now());
  }
  return cred.url;
}

// -----------------------------------------------------------------------------
// HTTP POST to DingTalk webhook
// -----------------------------------------------------------------------------

function postToWebhook(requestUrl: string, message: DingTalkMessage): Promise<void> {
  const url = new URL(requestUrl);
  const body = JSON.stringify(message);

  const options = {
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname + url.search,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    },
  };

  return new Promise<void>((resolve, reject) => {
    const httpModule = url.protocol === 'https:' ? require('https') : require('http');
    const req = httpModule.request(options, (res: any) => {
      let data = '';
      res.on('data', (chunk: string) => {
        data += chunk;
      });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          // 钉钉永远返回 HTTP 200，真正的成功要看 body 里的 errcode
          try {
            const parsed = JSON.parse(data);
            if (parsed.errcode !== undefined && parsed.errcode !== 0) {
              reject(
                new Error(`DingTalk API error: errcode=${parsed.errcode}, errmsg=${parsed.errmsg || 'unknown'}`)
              );
              return;
            }
          } catch {
            // body 非 JSON，2xx 视为成功
          }
          resolve();
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data || 'No response body'}`));
        }
      });
    });

    req.on('error', (err: Error) => reject(err));
    req.write(body);
    req.end();
  });
}

// -----------------------------------------------------------------------------
// Send with retry
// -----------------------------------------------------------------------------

/**
 * 发送一条钉钉消息到单个 webhook（带加签 + 固定间隔重试）。
 */
export async function sendDingTalkMessage(
  cred: DingTalkWebhookCredential,
  message: DingTalkMessage,
  options?: SenderOptions
): Promise<SendResult> {
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryIntervalMs = options?.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;

  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // 每次重试重新签名（timestamp 必须在 1 小时内，重试间隔久了旧签名会失效）
      const requestUrl = buildRequestUrl(cred);
      await postToWebhook(requestUrl, message);
      return { success: true, webhookUrl: cred.url, retryCount: attempt - 1 };
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
      console.log(`DingTalk webhook send failed (attempt ${attempt}/${maxRetries}): ${lastError}`);
      if (attempt < maxRetries) {
        await sleep(retryIntervalMs);
      }
    }
  }

  return {
    success: false,
    webhookUrl: cred.url,
    retryCount: maxRetries - 1,
    error: `All ${maxRetries} attempts failed. Last error: ${lastError}`,
  };
}

/**
 * 把一条消息发送到多个 webhook。
 */
export async function sendToMultipleWebhooks(
  creds: DingTalkWebhookCredential[],
  message: DingTalkMessage,
  options?: SenderOptions
): Promise<BatchSendResult> {
  const sentTo: string[] = [];
  const failedTo: string[] = [];
  let totalRetryCount = 0;

  for (const cred of creds) {
    const result = await sendDingTalkMessage(cred, message, options);
    totalRetryCount += result.retryCount;
    if (result.success) {
      sentTo.push(cred.url);
    } else {
      failedTo.push(cred.url);
    }
  }

  return { sentTo, failedTo, totalRetryCount };
}

// -----------------------------------------------------------------------------
// Dead letter
// -----------------------------------------------------------------------------

export async function writeToDeadLetter(failedNotification: FailedNotification): Promise<void> {
  const tableName = process.env.DEAD_LETTER_TABLE_NAME;
  if (!tableName) {
    console.error('DEAD_LETTER_TABLE_NAME environment variable is not configured');
    throw new Error('DEAD_LETTER_TABLE_NAME environment variable is not configured');
  }

  const item = {
    notificationId: crypto.randomUUID(),
    webhookUrl: failedNotification.webhookUrl,
    message: failedNotification.message,
    failedAt: new Date().toISOString(),
    error: failedNotification.error,
  };

  await getDynamoDBClient().send(new PutCommand({ TableName: tableName, Item: item }));
  console.log(`Written failed notification to dead letter table: ${item.notificationId}`);
}
