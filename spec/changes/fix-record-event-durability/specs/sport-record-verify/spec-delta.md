## ADDED Requirements

### Requirement: 记录提交和生效状态可恢复投递

WHEN 记录提交成功或判定状态完成迁移，系统 SHALL 在同一记录库事务写入对应消息。中继 SHALL 使用持久化的消息 ID、租约和重试时间投递。榜单 SHALL 按记录当前生效资格处理重复和乱序事件。

#### Scenario: 记录提交后应用退出

GIVEN 记录和待投递任务已经提交
WHEN 应用在首次 MQ 发送前退出并重启
THEN 待投递任务继续触发同一条记录的判定

#### Scenario: 较早的拒绝事件晚到

GIVEN 记录已经申诉通过且入榜
WHEN 榜单消费较早的状态事件
THEN 账本保留当前有效里程

#### Scenario: 投递过程中退出

GIVEN 中继已经领取消息并被中断
WHEN 租约到期
THEN 中继 SHALL 使用原消息 ID 再次领取并投递
