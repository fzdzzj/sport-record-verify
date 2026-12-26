package com.sportverify.mapmatch.service;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * 进程启动就绪后异步预热路网身份缓存（守护线程不阻塞启动探针与停机）。
 */
@Slf4j
@Component
@RequiredArgsConstructor
class RoadDatasetCacheWarmer {

    private final MapMatchService mapMatchService;

    @EventListener(ApplicationReadyEvent.class)
    void warmUpAsync() {
        Thread worker = new Thread(() -> {
            try {
                mapMatchService.warmUpRoadDataset();
            } catch (RuntimeException ex) {
                log.debug("启动预热路网身份缓存跳过（待首次请求再加载）：{}", ex.getMessage());
            }
        }, "road-dataset-cache-warmer");
        worker.setDaemon(true);
        worker.start();
    }
}
