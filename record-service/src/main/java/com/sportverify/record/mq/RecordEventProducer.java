package com.sportverify.record.mq;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sportverify.api.event.RecordStatusChanged;
import com.sportverify.api.event.RecordVerifyEvents;
import com.sportverify.api.event.VerifyEventDTO;
import com.sportverify.common.trace.TraceIds;
import com.sportverify.record.entity.RecordOutboxEntry;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.apache.rocketmq.client.producer.SendCallback;
import org.apache.rocketmq.client.producer.SendResult;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.spring.core.RocketMQTemplate;
import org.springframework.messaging.Message;
import org.springframework.messaging.support.MessageBuilder;
import org.springframework.stereotype.Component;

import java.time.LocalDateTime;
import java.util.UUID;

/**
 * 记录事件生产者（RocketMQ，规范「校验事件与幂等」）。
 *
 * <p>提交成功并迁移 VERIFYING 后异步发布 SUBMITTED 事件，由 verify-service 消费
 * 触发「拉轨迹 → 判定 → 回调」校验闭环。发送前捕获 MDC traceId，写入消息 userProperty，
 * 并在异步回调线程恢复（add-request-tracing）；不在提交请求线程上 syncSend。</p>
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class RecordEventProducer {

    private final RocketMQTemplate rocketMQTemplate;
    private final ObjectMapper objectMapper;

    public void publishOutbox(RecordOutboxEntry entry) throws Exception {
        String tag = entry.getEventType();
        Object event;
        if (RecordVerifyEvents.TAG_SUBMITTED.equals(tag)) {
            event = new VerifyEventDTO(entry.getEventId(), entry.getRecordId(), entry.getUserId(),
                    RecordVerifyEvents.EVENT_SUBMITTED, entry.getCreatedAt());
        } else if (RecordStatusChanged.isProjectionTag(tag)) {
            event = new RecordStatusChanged(entry.getEventId(), entry.getRecordId(), entry.getUserId(),
                    entry.getRecordVersion(), entry.getRecordStatus(), entry.getCreatedAt());
        } else {
            throw new IllegalArgumentException("未知记录事件类型：" + tag);
        }
        Message<?> message = buildMessage(objectMapper.writeValueAsString(event), entry.getTraceId());
        SendResult sent = rocketMQTemplate.syncSend(RecordVerifyEvents.TOPIC + ":" + tag, message);
        if (sent == null || sent.getSendStatus() != SendStatus.SEND_OK) {
            throw new IllegalStateException("Broker 未确认记录事件：" + entry.getEventId());
        }
    }

    /**
     * 兼容补偿扫描等调用方：异步提交发送。
     * @return 是否成功向 Producer 提交发送（非 Broker ACK）；提交阶段失败返回 false
     */
    public boolean publishSubmitted(Long recordId, Long userId) {
        boolean[] accepted = {true};
        publishSubmitted(recordId, userId, () -> accepted[0] = false);
        // 仅能观测到同步提交失败（序列化/提交发送）；Broker 异步失败由调用方下一轮补偿重试
        return accepted[0];
    }

    /**
     * 同步发布 SUBMITTED 事件（补偿路径专用，E18 TASK-256）。
     *
     * <p>与异步变体共享事件构造与 traceId header 装配（见 {@link #buildMessage}），但用
     * {@code syncSend} 等待 Broker 返回结果，返回值真实反映提交结果：成功 true、
     * 异常 log.error 后 false（不抛出）——Broker 不可达不再被异步回调晚于 return 求值
     * 掩盖成「已提交」假成功。</p>
     *
     * @return 是否成功提交至 Broker（false 由调用方走降级转人工）
     */
    public boolean publishSubmittedSync(Long recordId, Long userId) {
        VerifyEventDTO event = new VerifyEventDTO(
                UUID.randomUUID().toString(),
                recordId,
                userId,
                RecordVerifyEvents.EVENT_SUBMITTED,
                LocalDateTime.now());
        String traceId = TraceIds.current();
        try {
            String payload = objectMapper.writeValueAsString(event);
            Message<?> message = buildMessage(payload, traceId);
            String destination = RecordVerifyEvents.TOPIC + ":" + RecordVerifyEvents.TAG_SUBMITTED;
            rocketMQTemplate.syncSend(destination, message);
            log.info("已同步发布 SUBMITTED 事件：recordId={}, userId={}, traceId={}", recordId, userId, traceId);
            return true;
        } catch (Exception e) {
            log.error("同步发布 SUBMITTED 事件失败：recordId={}, userId={}", recordId, userId, e);
            return false;
        }
    }

    /**
     * 异步发布 SUBMITTED 事件。调用线程立即返回，不阻塞等待 Broker ACK。
     *
     * @param recordId  记录ID
     * @param userId    所属用户（冗余分片键）
     * @param onFailure 发送失败回调（在 RocketMQ 回调线程执行，已恢复 traceId）；成功不调用
     */
    public void publishSubmitted(Long recordId, Long userId, Runnable onFailure) {
        // eventId 全局唯一：消费者 SETNX 去重，保证重复投递只消费一次
        VerifyEventDTO event = new VerifyEventDTO(
                UUID.randomUUID().toString(),
                recordId,
                userId,
                RecordVerifyEvents.EVENT_SUBMITTED,
                LocalDateTime.now());
        // 发送前捕获：async 回调不在请求线程，MDC 不会自动传播
        String traceId = TraceIds.current();
        try {
            String payload = objectMapper.writeValueAsString(event);
            Message<?> message = buildMessage(payload, traceId);
            String destination = RecordVerifyEvents.TOPIC + ":" + RecordVerifyEvents.TAG_SUBMITTED;
            // Tag 区分事件类型；消息体为 JSON；traceId 经 header → RocketMQ userProperty
            rocketMQTemplate.asyncSend(destination, message, new SendCallback() {
                @Override
                public void onSuccess(SendResult sendResult) {
                    runWithTrace(traceId, () ->
                            log.info("已发布 SUBMITTED 事件：recordId={}, userId={}, traceId={}, msgId={}",
                                    recordId, userId, traceId,
                                    sendResult != null ? sendResult.getMsgId() : null));
                }

                @Override
                public void onException(Throwable e) {
                    runWithTrace(traceId, () -> {
                        // 发送失败不阻断提交（记录已落库）；由调用方降级 Feign 直调触发校验
                        log.error("发布 SUBMITTED 事件失败：recordId={}", recordId, e);
                        if (onFailure != null) {
                            onFailure.run();
                        }
                    });
                }
            });
        } catch (Exception e) {
            // 序列化/提交发送本身失败：同步触发失败回调（仍不在「等 Broker」语义上阻塞成功路径）
            log.error("发布 SUBMITTED 事件提交失败：recordId={}", recordId, e);
            if (onFailure != null) {
                onFailure.run();
            }
        }
    }

    /**
     * 装配 SUBMITTED 消息体与 traceId header（异步/同步变体共用，防重复）；
     * traceId 经 header → RocketMQ userProperty，仅非空时写入。
     */
    private Message<?> buildMessage(String payload, String traceId) {
        MessageBuilder<?> builder = MessageBuilder.withPayload(payload);
        if (traceId != null && !traceId.isBlank()) {
            builder.setHeader(TraceIds.HEADER, traceId);
        }
        return builder.build();
    }

    /** 异步线程恢复 / 清理 MDC，避免线程池复用串号 */
    private static void runWithTrace(String traceId, Runnable action) {
        TraceIds.put(traceId);
        try {
            action.run();
        } finally {
            TraceIds.clear();
        }
    }
}
