package com.sportverify.verify.consumer;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import com.sportverify.api.event.RecordVerifyEvents;
import com.sportverify.api.event.VerifyEventDTO;
import com.sportverify.verify.service.VerifyService;
import org.apache.rocketmq.client.consumer.DefaultMQPushConsumer;
import org.apache.rocketmq.common.message.MessageExt;
import org.apache.rocketmq.remoting.protocol.heartbeat.SubscriptionData;
import org.apache.rocketmq.spring.autoconfigure.RocketMQProperties;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.charset.StandardCharsets;
import java.time.LocalDateTime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 校验事件消费者单元测试（同 ID 重投 / 失败交 MQ 原生重试 / 解析失败丢弃）。
 *
 * <p>消费参数断言直接读 {@code buildConsumer(...)} 产出的**未启动**消费者实例：
 * 重试上限走 RocketMQ 原生 {@code maxReconsumeTimes}（超次由 broker 转
 * {@code %DLQ%verify-consumer-group}），业务侧不再有自建计数键与自建死信投递。</p>
 */
class VerifyEventConsumerTest {

    private VerifyService verifyService;
    private final ObjectMapper mapper = new ObjectMapper().registerModule(new JavaTimeModule());
    private VerifyEventConsumer consumer;

    @BeforeEach
    void setUp() {
        verifyService = mock(VerifyService.class);
        consumer = new VerifyEventConsumer(verifyService, mapper, mock(RocketMQProperties.class));
        // 消费组名经 @Value 注入，单测手工补（buildConsumer 用它构造原生消费者）
        ReflectionTestUtils.setField(consumer, "consumerGroup", "verify-consumer-group");
    }

    private MessageExt message() throws Exception {
        String body = mapper.writeValueAsString(
                new VerifyEventDTO("evt-1", 1L, 100L, RecordVerifyEvents.EVENT_SUBMITTED,
                        LocalDateTime.now()));
        MessageExt msg = mock(MessageExt.class);
        when(msg.getBody()).thenReturn(body.getBytes(StandardCharsets.UTF_8));
        when(msg.getMsgId()).thenReturn("msg-1");
        when(msg.getUserProperty(anyString())).thenReturn(null);
        return msg;
    }

    /** 消费参数：重试上限由 MQ 原生承载（maxReconsumeTimes=3），不再自建计数 */
    @Test
    void buildConsumer_enablesNativeMaxReconsumeTimes3() throws Exception {
        DefaultMQPushConsumer c = consumer.buildConsumer("127.0.0.1:9876");

        assertEquals(3, c.getMaxReconsumeTimes());
    }

    /** 消费参数：订阅表达式仍为 SUBMITTED Tag（抽取观测缝不得改坏订阅） */
    @Test
    void buildConsumer_subscribesSubmittedTag() throws Exception {
        DefaultMQPushConsumer c = consumer.buildConsumer("127.0.0.1:9876");

        // 坑：DefaultMQPushConsumer#getSubscription() 读的是另一枚从未被 subscribe() 填充的字段（恒 null），
        // 订阅真身在 impl 的 rebalance 容器里，只能从 getSubscriptionInner() 读。
        SubscriptionData sub = c.getDefaultMQPushConsumerImpl()
                .getSubscriptionInner().get(RecordVerifyEvents.TOPIC);
        assertNotNull(sub);
        assertEquals(RecordVerifyEvents.TAG_SUBMITTED, sub.getSubString());
    }

    /** 同 ID 重投仍交给校验服务确认持久判定及完成回调。 */
    @Test
    void handleMessage_replayedEventReachesVerificationAgain() throws Exception {
        MessageExt msg = message();

        ReflectionTestUtils.invokeMethod(consumer, "handleMessage", msg);
        ReflectionTestUtils.invokeMethod(consumer, "handleMessage", msg);

        verify(verifyService, times(2)).verify(1L);
    }

    /** 正常消费执行校验。 */
    @Test
    void handleMessage_firstTime_consumes() throws Exception {
        ReflectionTestUtils.invokeMethod(consumer, "handleMessage", message());

        verify(verifyService).verify(1L);
    }

    /** 消息体无法解析时丢弃并告警。 */
    @Test
    void handleMessage_unparseableBody_discards() throws Exception {
        MessageExt msg = mock(MessageExt.class);
        when(msg.getBody()).thenReturn("not-json".getBytes(StandardCharsets.UTF_8));
        when(msg.getUserProperty(anyString())).thenReturn(null);

        ReflectionTestUtils.invokeMethod(consumer, "handleMessage", msg);

        verify(verifyService, never()).verify(anyLong());
    }

    /** 失败抛给 MQ，同 ID 重投仍有机会恢复。 */
    @Test
    void handleMessage_failureAllowsRedeliveryOfSameEvent() throws Exception {
        MessageExt msg = message();
        when(verifyService.verify(1L)).thenThrow(new RuntimeException("校验失败")).thenReturn(null);

        assertThrows(RuntimeException.class,
                () -> ReflectionTestUtils.invokeMethod(consumer, "handleMessage", msg));
        ReflectionTestUtils.invokeMethod(consumer, "handleMessage", msg);

        verify(verifyService, times(2)).verify(1L);
    }
}
