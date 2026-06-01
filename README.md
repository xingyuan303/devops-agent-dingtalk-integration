# CloudWatch Alarm Auto RCA — 钉钉版

基于 AWS DevOps Agent 的 CloudWatch 告警自动根因分析系统（钉钉集成）。

CloudWatch 告警触发时，系统自动调用 DevOps Agent 进行根因调查，生成结构化 RCA 报告，
通过钉钉自定义机器人推送告警与根因/修复计划。同时提供钉钉企业应用 Bot，支持群里 @机器人
与 DevOps Agent 对话、触发改善计划、发起根因调查。

> 架构与逻辑迁移自飞书版项目 [devops-agent-feishu-integration](https://github.com/xingyuan303/devops-agent-feishu-integration)，
> 通知与 Bot 部分替换为钉钉实现。

---

## 系统架构

```
告警自动处理链路:
  CloudWatch Alarm ──→ EventBridge ──→ Step Functions ──→ Lambda 链
       (ALARM)          (规则匹配)        (.waitForTaskToken)
                                              │
       AlarmRouter → AlarmGrouper → RCAAnalyzer ──HMAC webhook──→ DevOps Agent
       (解析过滤)    (2min 聚合)    (触发调查后挂起)        ⋮ 异步调查 ⋮
                                              │
   EventBridge(aws.aidevops) ──→ InvestigationEventHandler
                                              │
                  ├─ phase 1: SendTaskSuccess 唤醒 SFN → 根因卡片 → 钉钉
                  │            并 UpdateBacklogTask 触发 mitigation 生成
                  └─ phase 2: Mitigation 事件 → 修复计划卡片 → 钉钉

钉钉 Bot 对话助手 (Lambda + API Gateway):
  用户 @Bot ──→ 钉钉云端 ──POST──→ API Gateway ──→ Lambda(验签+去重)
                                                       │ 即时 ack（sessionWebhook）
                                                       │ 异步自调用做长任务
                                                       ▼
                                                  DevOps Agent
                                                       │
                          sessionWebhook / OpenAPI 主动发送 ──→ 钉钉群
```

---

## 功能特性

- **自动告警捕获**：EventBridge 捕获 CloudWatch ALARM 状态变化
- **智能过滤 + 聚合**：all/custom 选择模式 + namespace / 正则 / 资源标签过滤；同资源 2 分钟聚合
- **自动根因分析**：HMAC webhook 触发 DevOps Agent，事件驱动回流（不占用 Lambda 计费时长）
- **双卡片推送**：第一条根因分析卡片，第二条修复计划卡片
- **钉钉 Bot 对话**：群里 @机器人 与 DevOps Agent 多轮对话
- **改善计划**：@Bot 发「改善计划」触发 EVALUATION，生成改进建议
- **根因调查回推**：@Bot 发「调查 …」发起 INVESTIGATION，完成后结果自动推回原群
- **配置热加载**：SSM Parameter Store 管理，5 分钟自动刷新
- **一键部署**：全部基础设施 CDK 定义，`cdk deploy` 完成

---

## 钉钉的两种机器人（务必区分）

| | 自定义机器人（Webhook） | 企业内部应用机器人 |
|---|---|---|
| **用途** | 告警/RCA 自动推送（系统→钉钉，单向） | 对话交互（用户↔系统，双向） |
| **创建位置** | 钉钉群设置 → 智能群助手 → 添加机器人 → 自定义 | [钉钉开放平台](https://open-dev.dingtalk.com) 创建企业内部应用 |
| **凭证** | 一个 Webhook URL +（加签）Secret | App Key + App Secret |
| **是否必须** | ✅ 必须（否则收不到告警推送） | ❌ 可选（不需要对话功能可不配） |

---

## 前置条件

- Node.js >= 20
- AWS CLI 已配置（`aws configure`），区域 us-east-1
- AWS CDK CLI（`npm install -g aws-cdk`）
- 已创建 AWS DevOps Agent Space

> **注意**：本项目用 `@aws-sdk/client-devops-agent` npm 包（已内置 DevOps Agent API 定义），
> 无需手动注入 service model，开箱即用。

---

## 一键部署

### 步骤一：配置钉钉

#### A. 告警推送（自定义机器人）

1. 打开接收告警的钉钉**群** → 群设置 → 智能群助手 → 添加机器人 → **自定义**
2. 安全设置勾选 **加签**，记录生成的 **Secret**（以 `SEC` 开头）
3. 完成后记录 **Webhook URL**（`https://oapi.dingtalk.com/robot/send?access_token=xxx`）

> 加签是推荐的安全设置；如果你的机器人用「IP 白名单」或「关键词」而非加签，把 `dingtalkWebhookSecret` 留空即可。

#### B. 对话 Bot（企业内部应用，可选）

1. [钉钉开放平台](https://open-dev.dingtalk.com) → 创建企业内部应用
2. 添加「机器人」能力，在「机器人与消息推送」里：
   - **消息接收模式**选择 **HTTP 模式**（不是 Stream）
   - 消息接收地址**先留空**（部署后回填）
3. 申请权限：`qyapi_robot_sendmsg`（主动发送消息）
4. 「凭证与基础信息」记录 **App Key** 和 **App Secret**
5. 发布应用上线，把机器人添加到目标群

### 步骤二：获取 DevOps Agent 信息

```bash
# Agent Space ID
aws devops-agent list-agent-spaces --region us-east-1 \
  --query 'agentSpaces[].{ID:agentSpaceId,Name:name}' --output table
```

在 Agent Space → Settings → Integrations → **Webhooks** → Add 创建 webhook，
记录 **Webhook URL** 和 **HMAC Secret**（只显示一次），写入 Secrets Manager：

```bash
aws secretsmanager create-secret \
  --region us-east-1 \
  --name cloudwatch-alarm-auto-rca-dingtalk/devops-agent-webhook \
  --secret-string '{"url":"https://event-ai.us-east-1.api.aws/webhook/generic/<id>","secret":"<HMAC-secret>"}'
```

### 步骤三：克隆并安装

```bash
git clone https://github.com/xingyuan303/devops-agent-dingtalk-integration.git
cd devops-agent-dingtalk-integration
npm install
```

### 步骤四：CDK Bootstrap（首次）

```bash
npx cdk bootstrap aws://<account-ID>/us-east-1
```

### 步骤五：部署

> **与飞书版并存部署（同账号同区域）**：本栈已做资源隔离——栈名 `CloudwatchAlarmAutoRcaDingtalkStack`、SSM 参数 `/cloudwatch-alarm-auto-rca-dingtalk/config`、secret `cloudwatch-alarm-auto-rca-dingtalk/...`、指标命名空间 `CloudWatchAlarmAutoRCA-DingTalk`、`aws.aidevops` 事件按本栈 `agentSpaceId` 过滤，均不与飞书栈冲突。**部署前先跑 `npx cdk diff` 确认全部为新建资源、无飞书资源被删改。** 注意：告警捕获规则（`aws.cloudwatch`）两栈都会触发，即每个告警飞书和钉钉都会各自 RCA 并通知（双跑预期行为）。

```bash
# 完整部署（告警推送 + 对话 Bot）
npx cdk deploy \
  -c agentSpaceId="你的-agent-space-id" \
  -c dingtalkWebhookUrl="https://oapi.dingtalk.com/robot/send?access_token=xxx" \
  -c dingtalkWebhookSecret="SECxxx" \
  -c dingtalkAppKey="dingxxxxxx" \
  -c dingtalkAppSecret="你的-app-secret"

# 仅告警推送（不含对话 Bot）
npx cdk deploy \
  -c agentSpaceId="你的-agent-space-id" \
  -c dingtalkWebhookUrl="https://oapi.dingtalk.com/robot/send?access_token=xxx" \
  -c dingtalkWebhookSecret="SECxxx" \
  -c deployDingtalkBot=false
```

| context 参数 | 必填 | 说明 |
|---|---|---|
| `agentSpaceId` | ✅ | DevOps Agent Space ID |
| `dingtalkWebhookUrl` | ✅ | 自定义机器人 Webhook URL（告警推送） |
| `dingtalkWebhookSecret` | ❌ | 自定义机器人加签 Secret（启用加签时填） |
| `dingtalkAppKey` | ❌ | 企业应用 App Key（部署 Bot 必填） |
| `dingtalkAppSecret` | ❌ | 企业应用 App Secret（部署 Bot 必填） |
| `deployDingtalkBot` | ❌ | `false` 关闭 Bot，默认按 AppKey/Secret 是否提供自动判断 |
| `devopsAgentWebhookSecretName` | ❌ | Secrets Manager secret 名，默认 `cloudwatch-alarm-auto-rca-dingtalk/devops-agent-webhook` |

### 步骤六：回填钉钉消息接收地址（仅 Bot）

部署完成后 CDK 输出：
```
DingTalkBotWebhookUrl = https://xxxx.execute-api.us-east-1.amazonaws.com/prod/webhook
```

回到钉钉开放平台 → 你的应用 → 机器人与消息推送 → **消息接收地址**填上面 URL → 保存。
钉钉会发一次验签请求（Lambda 用 App Secret 验签后返回 200）。

### 步骤七：验证

```bash
# 验证告警推送：把 SNS... 不，本架构是 EventBridge 直接捕获告警，
# 直接手动把任意告警置为 ALARM 即可
aws cloudwatch set-alarm-state \
  --alarm-name "任意已存在的告警名" \
  --state-value ALARM \
  --state-reason "Testing RCA pipeline" \
  --region us-east-1

# 验证对话 Bot：钉钉群里 @机器人 发送 "menu"
```

---

## 使用方式

### 1. 自动告警 RCA（无需操作）

任何 CloudWatch 告警进入 ALARM → 自动解析、过滤、聚合 → 调用 DevOps Agent →
根因分析卡片推到钉钉群 → 几分钟后修复计划卡片单独推送。

默认 `alarmSelectionMode='all'`（所有 ALARM 都触发）。改 SSM Parameter
`/cloudwatch-alarm-auto-rca-dingtalk/config` 即可热更新筛选规则，无需重新部署：

```bash
# 只 RCA 指定告警（白名单）
aws ssm put-parameter --region us-east-1 \
  --name /cloudwatch-alarm-auto-rca-dingtalk/config --overwrite --type String \
  --value '{"version":"1.0.0","alarmSelectionMode":"custom","selectedAlarmNames":["EC2-HighCPU"],"alarmFilters":[],"dingtalkWebhooks":[{"url":"https://oapi.dingtalk.com/robot/send?access_token=xxx","secret":"SECxxx","name":"默认群","routingRules":[]}],"rcaTimeout":600,"retryPolicy":{"maxRetries":1,"initialDelay":5,"backoffMultiplier":2},"groupingWindow":120,"enabledNamespaces":["AWS/EC2","AWS/RDS"],"retentionDays":90}'
```

筛选规则（`alarmFilters[]`，exclude 优先于 include）：

| type | 含义 | value 举例 |
|---|---|---|
| `namespace` | 指标 namespace 完全相等 | `"AWS/EC2"` |
| `name_pattern` | 告警名正则 | `"^prod-.*"` |
| `tag` | 资源 AWS 标签（key=value），仅当存在 tag 规则时才查 Tagging API | `"project=alpha"` |

多群路由：在 `dingtalkWebhooks[].routingRules` 里按 `namespace` / `tag` / `alarmName` 三种字段把不同告警路由到不同群（`field` + `pattern` + `match`，match 支持 equals/contains/regex）。

### 2. 钉钉 Bot 对话

群里 @机器人 + 关键词：

| 发送 | 行为 |
|------|------|
| `menu` / `菜单` / `帮助` | 显示使用说明 |
| `改善计划` / `改进建议` | 触发一次 EVALUATION，生成改进建议（约 30s-2min） |
| `查看建议` | 列出 Agent Space 已有改进建议 |
| `调查 <问题描述>` | 发起 INVESTIGATION，完成后结果自动推回群里 |
| 其它任意问题 | 与 DevOps Agent 多轮对话 |

例如：
```
@DevOps Agent 调查 prod-db 最近的连接数飙升
@DevOps Agent 最近一周有哪些告警？
@DevOps Agent 改善计划
```

> ⚠️ 改善计划依赖窗口内有已完成的 INVESTIGATION，若近期没有调查会提示先触发一次调查。

---

## 钉钉 vs 飞书 实现差异

| 维度 | 飞书 | 钉钉 |
|------|------|------|
| 告警接收 | 自定义机器人 Webhook | 自定义机器人 Webhook（HMAC 加签 URL） |
| 卡片格式 | `interactive` + lark_md（`#` 标题要转 `**bold**`） | `actionCard`/`markdown`（**原生支持 `#` 标题**） |
| 加签 | 无（靠 token） | `sign=base64(HMAC-SHA256(secret, ts\nsecret))` 拼 URL |
| 成功判定 | body `code!=0` | body `errcode!=0` |
| Bot 事件 | 事件订阅 + challenge 验证 | HTTP outgoing + `timestamp`/`sign` header 验签 |
| Bot 即时回复 | tenant_access_token + reply API | **sessionWebhook**（回调自带，无需 token） |
| Bot 延迟推送 | 同 token 发 chat | **OpenAPI** `groupMessages/send`（sessionWebhook 已过期） |
| Bot 交互 | 卡片按钮 `card.action.trigger` 回调 | **关键词路由**（HTTP 模式按钮无法回调后端） |

---

## CDK 部署的资源

| 资源 | 类型 | 说明 |
|------|------|------|
| WorkflowExecutionTable / AlarmGroupTable / DeadLetterNotificationTable | DynamoDB | 工作流/聚合/死信 |
| ChatInvestigationMappingTable / EventDedupTable | DynamoDB | chat 映射 / 事件去重 |
| AlarmRouter / AlarmGrouper / RCAAnalyzer / DingTalkNotifier / InvestigationEventHandler | Lambda | 核心链路 |
| DingTalkBot | Lambda | Bot 对话（可选） |
| DingTalkBotApi | API Gateway | Bot HTTP 回调端点（可选） |
| AlarmRCAWorkflow | Step Functions | 工作流编排 |
| CloudWatchAlarmRule / DevOpsAgentInvestigationRule | EventBridge | 告警 / Agent 事件捕获 |
| SystemConfig | SSM Parameter | 系统配置 |
| WorkflowFailureAlarm / NotificationFailureAlarm | CloudWatch Alarm | 自监控 |

---

## 开发

```bash
npm install          # 安装依赖
npm run build        # 编译 TypeScript
npm run lint         # 类型检查 (tsc --noEmit)
npm test             # 运行测试
npm run synth        # 生成 CloudFormation 模板
```

---

## 清理

```bash
npx cdk destroy
```

---

## 许可证

ISC
