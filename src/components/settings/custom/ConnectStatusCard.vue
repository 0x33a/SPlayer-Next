<script setup lang="ts">
import { useCopyText } from "@/composables/useCopyText";
import { toast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settings";
import { useConnectStore } from "@/stores/connect";
import IconLucideCopy from "~icons/lucide/copy";
import IconLucideQrCode from "~icons/lucide/qr-code";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const { copy } = useCopyText();
const settings = useSettingsStore();
const connect = useConnectStore();
const restarting = ref(false);

const status = computed(() => connect.serverStatus);
const address = computed(() => {
  const host = status.value.host ?? "0.0.0.0";
  const port = status.value.port ?? settings.system.connect.port;
  return `http://${host}:${port}`;
});

/** 重启局域网 Connect 服务 */
const restart = async (): Promise<void> => {
  if (!settings.system.connect.enabled || restarting.value) return;
  restarting.value = true;
  try {
    const result = await window.api.connect.restart();
    connect.serverStatus = result;
    if (result.listening) {
      toast.success(t("settings.connect.restarted"));
    } else if (result.error?.code === "EADDRINUSE") {
      toast.error(t("settings.connect.portInUse", { port: settings.system.connect.port }));
    } else if (result.error) {
      toast.error(result.error.message);
    }
  } finally {
    restarting.value = false;
  }
};

/** 打开 6 位配对码与二维码弹窗 */
const openPairCode = async (): Promise<void> => {
  connect.pairCodeOpen = true;
  if (status.value.listening) {
    await connect.generatePairCode();
  }
};
</script>

<template>
  <div
    class="flex flex-wrap items-center gap-3 rounded-xl bg-surface-panel border border-solid border-outline-variant/15 px-4 py-3"
  >
    <span
      class="size-2 shrink-0 rounded-full"
      :class="
        status.listening ? 'bg-green-500' : status.error ? 'bg-red-500' : 'bg-on-surface-variant/40'
      "
    />
    <span class="shrink-0 text-sm text-on-surface-variant">
      {{ status.listening ? t("settings.connect.running") : t("settings.connect.stopped") }}
    </span>
    <span
      v-if="status.listening && status.connectedClients > 0"
      class="shrink-0 text-xs text-on-surface-variant/75 tabular-nums"
    >
      {{ t("settings.connect.clients", { count: status.connectedClients }) }}
    </span>
    <div
      class="min-w-0 flex-1 truncate rounded-lg bg-on-surface/5 px-3 py-2 font-mono text-sm text-on-surface-variant tabular-nums"
    >
      {{ address }}
    </div>
    <SButton
      variant="ghost"
      circle
      size="small"
      :disabled="!status.listening"
      @click="copy(address)"
    >
      <template #icon><IconLucideCopy /></template>
    </SButton>
    <SButton
      v-if="status.listening"
      type="primary"
      variant="secondary"
      size="small"
      @click="openPairCode"
    >
      <template #icon><IconLucideQrCode /></template>
      {{ t("connect.pair.showCode") }}
    </SButton>
    <SButton
      type="primary"
      variant="secondary"
      size="small"
      :disabled="!settings.system.connect.enabled"
      :loading="restarting"
      @click="restart"
    >
      {{ t("settings.connect.restart") }}
    </SButton>
  </div>
</template>
