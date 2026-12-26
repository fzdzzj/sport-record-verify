<template>
  <!--
    D 的独立赛段成绩组件接入位。A 只拥有这个挂载容器和入参契约：
    recordId：当前记录；points：已按权限读取完成的完整轨迹。
    D 的组件可自行加载赛段成绩、榜单明细与历史版本，不应修改本页其他方法。
  -->
  <section
    id="record-segment-effort-slot"
    data-testid="record-segment-effort-slot"
    data-owner="D"
    :data-record-id="recordId"
    class="record-segment-effort-slot"
  >
    <slot />
  </section>
</template>

<script setup lang="ts">
import type { TrackPointDTO } from '@/api/client'

defineProps<{
  recordId: string
  points: TrackPointDTO[]
}>()
</script>
