import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { Construct } from 'constructs';

export interface AlarmForwarderStackProps extends cdk.StackProps {
  /** 接收转发事件的区域（= Agent Space / 主栈所在区域）。 */
  destinationRegion: string;
}

/**
 * 跨区域告警转发栈。
 *
 * 部署到每个“远端”区域——告警在这里产生，但主 RCA 管道没有部署在这里。
 * 它捕获本区域默认事件总线上的 `CloudWatch Alarm State Change`（state=ALARM）
 * 事件，转发到 destinationRegion 的【默认】事件总线，由主栈的
 * CloudWatchAlarmRule 原样接住并走后续 RCA 流程。
 *
 * 转发过来的事件保留原始 source / detail-type / account / region，因此
 * alarm-router/parser.ts 仍能按告警真正所在的区域拼出正确的资源 ARN，
 * 主管道侧无需任何改动。
 *
 * 跨区域约束：EventBridge 允许一条规则把事件 target 到另一区域的【默认】
 * （或经典自定义）事件总线，但不允许 target v2 自定义总线（ARN 含
 * `event-busv2`），否则请求会被拒绝。这里打的是目标区域的 default 总线，合法。
 * Ref: https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-cross-region.html
 */
export class AlarmForwarderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AlarmForwarderStackProps) {
    super(scope, id, props);

    const destBusArn =
      `arn:aws:events:${props.destinationRegion}:${this.account}:event-bus/default`;

    const destinationBus = events.EventBus.fromEventBusArn(
      this,
      'DestinationDefaultBus',
      destBusArn,
    );

    new events.Rule(this, 'ForwardCloudWatchAlarmRule', {
      description:
        `Forward CloudWatch ALARM state-change events from ${this.region} ` +
        `to the default event bus in ${props.destinationRegion} for RCA processing`,
      eventPattern: {
        source: ['aws.cloudwatch'],
        detailType: ['CloudWatch Alarm State Change'],
        detail: { state: { value: ['ALARM'] } },
      },
      // targets.EventBus 会自动创建一个带 events:PutEvents(目标总线) 的 IAM 角色。
      // 同账号跨区域：目标默认总线接受本账号角色的 PutEvents，无需总线资源策略。
      targets: [new targets.EventBus(destinationBus)],
    });
  }
}
