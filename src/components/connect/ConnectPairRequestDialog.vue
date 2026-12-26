<script setup lang="ts">
import { useConnectStore } from "@/stores/connect";

const { t } = useI18n();
const connect = useConnectStore();
const remainingSec = ref(0);
let timer: number | null = null;

const open = computed({
  get: () => connect.pendingPairRequest !== null,
  set: (value: boolean) => {
    if (!value && connect.pendingPairRequest) {
      void connect.respondPairRequest(connect.pendingPairRequest.requestId, false);
    }
  },
});

/** 更新 60s 超时倒计时 */
const syncRemaining = (): void => {
  const expiresAt = connect.pendingPairRequest?.expiresAt ?? 0;
  remainingSec.value = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
};

watch(
  () => connect.pendingPairRequest,
  (req) => {
    if (req) {
      syncRemaining();
      if (timer === null) timer = window.setInterval(syncRemaining, 1000);
    } else if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  },
);

onBeforeUnmount(() => {
  if (timer !== null) window.clearInterval(timer);
});

const respond = (approved: boolean): void => {
  const req = connect.pendingPairRequest;
  if (!req) return;
  void connect.respondPairRequest(req.requestId, approved);
};
</script>

<template>
  <SDialog v-model:open="open" :title="t('connect.pair.incomingTitle')" width="380px">
    <div v-if="connect.pendingPairRequest" class="flex flex-col items-center gap-4 py-1">
      <p class="m-0 text-center text-sm text-on-surface-variant">
        {{
          t("connect.pair.incomingDesc", {
            name: connect.pendingPairRequest.clientName,
          })
        }}
      </p>
      <div
        class="rounded-xl bg-on-surface/6 border border-solid border-outline-variant/15 px-6 py-3 text-3xl font-bold tracking-[0.28em] tabular-nums"
      >
        {{ connect.pendingPairRequest.verifyCode }}
      </div>
      <span class="text-xs text-on-surface-variant tabular-nums">
        {{ t("connect.pair.expiresIn", { seconds: remainingSec }) }}
      </span>
      <div class="flex w-full gap-2.5 pt-1">
        <SButton class="flex-1" variant="secondary" @click="respond(false)">
          {{ t("connect.pair.reject") }}
        </SButton>
        <SButton class="flex-1" type="primary" @click="respond(true)">
          {{ t("connect.pair.allow") }}
        </SButton>
      </div>
    </div>
  </SDialog>
</template>
