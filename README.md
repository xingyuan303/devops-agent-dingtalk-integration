# CloudWatch Alarm Auto RCA — 钉钉版

基于 AWS DevOps Agent 的 CloudWatch 告警自动根因分析系统（钉钉集成）。

CloudWatch 告警触发时，系统自动调用 DevOps Agent 进行根因调查，生成结构化 RCA 报告，
通过钉钉自定义机器人推送告警与根因/修复计划。同时提供钉钉企业应用 Bot，支持群里 @机器人
与 DevOps Agent 对话、触发改善计划、发起根因调查。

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
- **多区域覆盖**：主管道部署在一个区域（默认 us-east-1），其余区域的告警经 EventBridge 跨区域转发到主区域统一处理（见「多区域部署」）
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
- AWS CLI 已配置（`aws configure`）
- AWS CDK CLI（`npm install -g aws-cdk`）
- 已创建 AWS DevOps Agent Space（**主区域默认 us-east-1**——即主管道与 `aws.aidevops` 回流事件所在区域）
- 若告警分布在多个区域，先读「多区域部署」一节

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
# 主区域（Agent Space 所在区域）
npx cdk bootstrap aws://<account-ID>/us-east-1
# 如启用多区域告警转发，远端区域也各 bootstrap 一次（见「多区域部署」）
npx cdk bootstrap aws://<account-ID>/us-west-2
npx cdk bootstrap aws://<account-ID>/us-east-2
```

### 步骤五：部署

```bash
# 完整部署（主栈 + 跨区域转发栈 + 对话 Bot）
npx cdk deploy --all \
  -c agentSpaceId="你的-agent-space-id" \
  -c dingtalkWebhookUrl="https://oapi.dingtalk.com/robot/send?access_token=xxx" \
  -c dingtalkWebhookSecret="SECxxx" \
  -c dingtalkAppKey="dingxxxxxx" \
  -c dingtalkAppSecret="你的-app-secret"

# 仅告警推送（不含对话 Bot）
npx cdk deploy --all \
  -c agentSpaceId="你的-agent-space-id" \
  -c dingtalkWebhookUrl="https://oapi.dingtalk.com/robot/send?access_token=xxx" \
  -c dingtalkWebhookSecret="SECxxx" \
  -c deployDingtalkBot=false
```

> `--all` 会同时部署主栈与各跨区域转发栈（`AlarmForwarder-*`）。只用单区域时，把 `bin/app.ts` 的 `REMOTE_ALARM_REGIONS` 设为 `[]`（不创建转发栈），或改用 `npx cdk deploy CloudwatchAlarmAutoRcaDingtalkStack`。

| context 参数 | 必填 | 说明 |
|---|---|---|
| `agentSpaceId` | ✅ | DevOps Agent Space ID |
| `dingtalkWebhookUrl` | ✅ | 自定义机器人 Webhook URL（告警推送） |
| `dingtalkWebhookSecret` | ❌ | 自定义机器人加签 Secret（启用加签时填） |
| `dingtalkAppKey` | ❌ | 企业应用 App Key（部署 Bot 必填） |
| `dingtalkAppSecret` | ❌ | 企业应用 App Secret（部署 Bot 必填） |
| `deployDingtalkBot` | ❌ | `false` 关闭 Bot，默认按 AppKey/Secret 是否提供自动判断 |
| `devopsAgentWebhookSecretName` | ❌ | Secrets Manager secret 名，默认 `cloudwatch-alarm-auto-rca-dingtalk/devops-agent-webhook` |

> `dingtalkWebhookUrl` / `dingtalkWebhookSecret` 仅在**首次部署**时用于初始化 SSM 配置（seed-once）。之后增改群、加路由规则请直接改 SSM 配置参数（见下文「SSM 配置参数」），重新 `cdk deploy` 不会覆盖、用新的 `-c` 值也不会生效。

### 步骤六：回填钉钉消息接收地址（仅 Bot）

部署完成后 CDK 输出：
```
DingTalkBotWebhookUrl = https://xxxx.execute-api.us-east-1.amazonaws.com/prod/webhook
```

回到钉钉开放平台 → 你的应用 → 机器人 → 将「消息接收模式」设为 **HTTP 模式** → 在「消息接收地址」填上面的 URL → 保存。

> 钉钉 HTTP 模式保存时**不做** URL 验证握手，只有在群里 @机器人时才会把消息（带 `timestamp`/`sign` header）POST 到该地址。确认是否配好：把机器人加进群、@它发 `menu`，查看 Bot Lambda 日志是否收到请求且验签通过。

### 步骤七：验证

```bash
# 验证告警推送：本架构由 EventBridge 直接捕获告警状态变化，
# 手动把任意已存在的告警置为 ALARM 即可触发
aws cloudwatch set-alarm-state \
  --alarm-name "任意已存在的告警名" \
  --state-value ALARM \
  --state-reason "Testing RCA pipeline" \
  --region us-east-1

# 验证对话 Bot：钉钉群里 @机器人 发送 "menu"

# 验证多区域转发：在远端区域把任意告警置为 ALARM，
# 确认主区域（us-east-1）Step Functions 被触发、钉钉群收到卡片
aws cloudwatch set-alarm-state \
  --alarm-name "远端区域任意已存在的告警名" \
  --state-value ALARM --state-reason "Testing cross-region forwarding" \
  --region us-west-2
```

---

## 多区域部署（跨区域告警转发）

**为什么需要**：CloudWatch 告警的状态变化事件只在**告警所在区域**的 EventBridge 默认总线上发出。主 RCA 管道（Step Functions + 调查 webhook + 回流处理 + 钉钉推送）只部署在**一个**区域，因此其它区域的告警必须跨区域转发过来，否则不会触发调查。

**DevOps Agent 侧不用操心**：一个 Agent Space 就能发现并调查关联账号**所有区域**的资源，无需每个区域各建一个（官方：[AWS DevOps Agent Supported Regions](https://docs.aws.amazon.com/devopsagent/latest/userguide/about-aws-devops-agent-supported-regions.html)）。要按区域处理的只有「告警捕获」这一环。

**怎么配**：编辑 `bin/app.ts` 顶部两个常量：

```ts
const PRIMARY_REGION = 'us-east-1';                       // 主管道 + Agent Space 所在区域
const REMOTE_ALARM_REGIONS = ['us-west-2', 'us-east-2'];  // 其余有告警的区域，改成你自己的；[] = 仅单区域
```

**机制**：`lib/alarm-forwarder-stack.ts`（`AlarmForwarderStack`）部署到每个远端区域，捕获本区域 `state=ALARM` 的告警事件，转发到 `PRIMARY_REGION` 的**默认事件总线**；主栈的 `CloudWatchAlarmRule` 原样接住。转发事件保留原始 `region` / `account` / `detail`，因此资源 ARN 仍按告警真正所在区域拼，主管道无需改动；转发用的 IAM 角色由 CDK 自动创建。

**约束 / 注意**：

- 跨区域只能 target **默认（或经典自定义）总线**，不能是 v2 自定义总线，否则 EventBridge 拒绝（[官方说明](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-cross-region.html)）。本项目打的就是主区域默认总线，合法。
- **同账号**跨区域免总线资源策略；若告警分布在**不同成员账号**，还需在主区域默认总线加资源策略放行来源账号，并把转发栈部署到各账号。
- 聚合（2 分钟）与每日限频都在主区域统一做，远端只负责转发，不会重复触发。

**部署**：远端区域先各 `cdk bootstrap` 一次（见步骤四），再 `npx cdk deploy --all`（会一起部署 `AlarmForwarder-us-west-2`、`AlarmForwarder-us-east-2`）。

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
  --value '{"version":"1.0.0","alarmSelectionMode":"custom","selectedAlarmNames":["EC2-HighCPU"],"alarmFilters":[],"dingtalkWebhooks":[{"url":"https://oapi.dingtalk.com/robot/send?access_token=xxx","secret":"SECxxx","name":"默认群","routingRules":[]}],"rcaTimeout":600,"retryPolicy":{"maxRetries":1,"initialDelay":5,"backoffMultiplier":2},"groupingWindow":120,"retentionDays":90}'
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

## SSM 配置参数

路径：`/cloudwatch-alarm-auto-rca-dingtalk/config`。Lambda 每 5 分钟自动刷新，改完**无需重新部署**。

```json
{
  "version": "1.0.0",
  "alarmSelectionMode": "all",          // "all"=所有告警都 RCA；"custom"=只 RCA 白名单
  "selectedAlarmNames": [],             // custom 模式下的告警名白名单
  "alarmFilters": [                     // 过滤规则（exclude 优先于 include）
    {"type": "namespace",    "value": "AWS/EC2",   "action": "include"},
    {"type": "name_pattern", "value": "^prod-.*",  "action": "include"},
    {"type": "tag",          "value": "env=production", "action": "include"}
  ],
  "dingtalkWebhooks": [                 // 钉钉群 Webhook + 加签 secret + 路由规则
    {
      "url": "https://oapi.dingtalk.com/robot/send?access_token=xxx",
      "secret": "SECxxx",               // 自定义机器人加签 secret；未启用加签则留空 ""
      "name": "默认告警群",
      "routingRules": []                // 空=catch-all（收全部告警）
    }
  ],
  "rcaTimeout": 600,                    // RCA 等待 DevOps Agent 调查的超时（秒）
  "retryPolicy": {"maxRetries": 1, "initialDelay": 5, "backoffMultiplier": 2},
  "groupingWindow": 120,                // 同资源告警聚合窗口（秒）
  "retentionDays": 90,                  // DynamoDB 记录 TTL（天）
  "frequencyCap": {                     // 按告警名每日限频（可选，默认关）
    "enabled": false,
    "maxPerDay": 3,
    "utcOffsetHours": 8
  }
}
```

字段说明：
- `alarmFilters[]` 每条 = `type`(`namespace` 精确 / `name_pattern` 正则 / `tag` 资源标签 `key=value`) + `value` + `action`(`include`/`exclude`)。`exclude` 优先于 `include`；`alarmSelectionMode='custom'` 优先于 `alarmFilters`。
- `dingtalkWebhooks[].routingRules[]` 每条 = `field`(`namespace`/`tag`/`alarmName`) + `pattern` + `match`(`equals`/`contains`/`regex`)。一条告警发给**所有命中的群**；空 `routingRules` = catch-all；无任何群命中时广播兜底。
- `tag` 过滤/路由按需查询：仅当配置里存在 tag 规则时，才调用 `tag:GetResources` 拉资源标签（无 tag 规则则零额外 API 调用）。支持 alarm-router 能拼出 ARN 的服务（EC2/RDS/Lambda/ELB/SQS/DynamoDB/S3/ECS/SNS/ElastiCache/OpenSearch/Kinesis/EFS/Redshift/CloudFront/GameLift/Step Functions/EKS）。

### 按告警名限频（每日调查上限，可选，默认关）

防止同一个告警名一天内反复触发调查刷屏。开启后，**同一告警名每个自然日只触发前 N 次调查，超出的被抑制**（记 `filterReason=frequency_cap`，不进聚合/调查）。

```json
{
  "frequencyCap": { "enabled": true, "maxPerDay": 3, "utcOffsetHours": 8 }
}
```

- `enabled`：开关，**默认 `false`**——不配或为 `false` 时此功能完全不生效（对未启用的部署零影响）。
- `maxPerDay`：每个告警名每天最多触发几次调查；**第 `maxPerDay+1` 次起抑制**（例：3 = 当天前 3 次正常调查，第 4 次起不再触发）。
- `utcOffsetHours`：自然日按哪个时区"零点"清零，`8` = UTC+8（北京）。改这个值即可换时区，**热加载生效，无需重新部署**。
- 计数按**告警名**（跨资源同名告警合并计数）；与"同资源 2 分钟聚合"相互独立。
- 容错：计数存储不可用时**放行**（宁可多发，不漏发）。
- 被抑制的告警计入 `AlarmsFiltered` 自定义指标，可在 CloudWatch 观察。

> **配置持久化（seed-once）**：该参数由 CDK 在**首次部署时创建一次默认值**，之后的 `cdk deploy` **不会覆盖**它。用 `aws ssm put-parameter` 改的群、路由规则会**永久保留**。

验证当前生效的配置：

```bash
aws ssm get-parameter --region us-east-1 \
  --name /cloudwatch-alarm-auto-rca-dingtalk/config \
  --query Parameter.Value --output text
```

---

## CDK 部署的资源

| 资源 | 类型 | 说明 |
|------|------|------|
| WorkflowExecutionTable / AlarmGroupTable / DeadLetterNotificationTable | DynamoDB | 工作流/聚合/死信 |
| ChatInvestigationMappingTable / EventDedupTable / FrequencyCapTable | DynamoDB | chat 映射 / 事件去重 / 告警名限频计数 |
| AlarmRouter / AlarmGrouper / RCAAnalyzer / DingTalkNotifier / InvestigationEventHandler | Lambda | 核心链路 |
| DingTalkBot | Lambda | Bot 对话（可选） |
| DingTalkBotApi | API Gateway | Bot HTTP 回调端点（可选） |
| AlarmRCAWorkflow | Step Functions | 工作流编排 |
| CloudWatchAlarmRule / DevOpsAgentInvestigationRule | EventBridge | 告警 / Agent 事件捕获 |
| ForwardCloudWatchAlarmRule（`AlarmForwarder-*` 栈，每个远端区域一个） | EventBridge | 把远端区域 ALARM 事件跨区域转发到主区域默认总线 |
| SeedSystemConfig | 自定义资源 → SSM 参数 | 系统配置（seed-once：首次部署创建，之后不覆盖） |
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
npx cdk destroy --all
```

---

## 许可证

ISC
