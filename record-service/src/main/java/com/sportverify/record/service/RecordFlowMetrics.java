package com.sportverify.record.service;

import com.sportverify.common.exception.BizException;
import com.sportverify.common.result.ResultCode;
import com.sportverify.record.mapper.RecordOutboxMapper;
import com.sportverify.record.mapper.SportRecordMapper;
import io.micrometer.core.instrument.Gauge;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.time.LocalDateTime;
import java.util.concurrent.atomic.AtomicLong;

@Component
public class RecordFlowMetrics {
    private final SportRecordMapper records;
    private final RecordOutboxMapper outbox;
    private final MeterRegistry registry;
    private final long maxOldestSeconds;
    private final AtomicLong oldestSeconds = new AtomicLong();
    private final AtomicLong exhausted = new AtomicLong();

    public RecordFlowMetrics(SportRecordMapper records, RecordOutboxMapper outbox, MeterRegistry registry,
                             @Value("${record.admission.max-oldest-seconds:0}") long maxOldestSeconds) {
        this.records = records;
        this.outbox = outbox;
        this.registry = registry;
        this.maxOldestSeconds = maxOldestSeconds;
        Gauge.builder("record.verification.pending.oldest.seconds", oldestSeconds, AtomicLong::get)
                .register(registry);
        Gauge.builder("record.outbox.exhausted", exhausted, AtomicLong::get).register(registry);
    }

    @Scheduled(fixedDelayString = "${record.metrics.interval-ms:10000}", initialDelay = 10000)
    void sample() {
        oldestSeconds.set(records.oldestPendingSeconds());
        exhausted.set(outbox.countExhausted());
    }

    public void checkAdmission() {
        if (maxOldestSeconds > 0 && oldestSeconds.get() >= maxOldestSeconds) {
            throw new BizException(ResultCode.SUBMISSION_BACKLOG);
        }
    }

    public void accepted() {
        registry.counter("record.submission.accepted").increment();
    }

    public void decided(int status, LocalDateTime createdAt) {
        registry.counter("record.verification.completed", "status", String.valueOf(status)).increment();
        if (createdAt != null) {
            Duration delay = Duration.between(createdAt, LocalDateTime.now());
            if (!delay.isNegative()) {
                Timer.builder("record.verification.end.to.end").publishPercentileHistogram()
                        .register(registry).record(delay);
            }
        }
    }
}
