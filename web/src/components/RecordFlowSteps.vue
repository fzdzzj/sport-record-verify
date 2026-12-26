<template>
  <a-card v-if="steps.length" size="small" title="记录处理进度" class="mb-4">
    <a-steps size="small" :current="currentIndex" class="record-flow-steps">
      <a-step
        v-for="step in steps"
        :key="step.key"
        :title="step.title"
        :description="step.description"
        :status="step.status"
      />
    </a-steps>
  </a-card>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { RecordFlowStep } from '@/utils/record-flow'

const props = defineProps<{
  steps: RecordFlowStep[]
}>()

const currentIndex = computed(() => {
  const processing = props.steps.findIndex((step) => step.status === 'process')
  if (processing >= 0) return processing
  const unfinished = props.steps.findIndex((step) => step.status === 'wait' || step.status === 'error')
  return unfinished >= 0 ? unfinished : Math.max(0, props.steps.length - 1)
})
</script>
