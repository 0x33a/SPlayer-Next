<script setup lang="ts">
import type { ConnectTrustDirection } from "@shared/types/connect";
import { useConnectStore } from "@/stores/connect";
import { toast } from "@/composables/useToast";
import IconLucideTrash2 from "~icons/lucide/trash-2";
import IconLucideLaptop from "~icons/lucide/laptop";
import IconLucideSmartphone from "~icons/lucide/smartphone";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const connect = useConnectStore();

/** 获取信任方向文案 */
const directionLabel = (direction?: ConnectTrustDirection): string => {
  if (direction === "mutual") return t("settings.connect.directionMutual");
  if (direction === "outgoing") return t("settings.connect.directionOutgoing");
  return t("settings.connect.directionIncoming");
};

/** 格式化最近活跃时间戳 */
const formatTime = (ms: number): string => {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "";
  }
};

/** 吊销指定已信任设备 */
const revoke = async (deviceId: string, name: string): Promise<void> => {
  await connect.revokeDevice(deviceId);
  toast.success(t("settings.connect.revoked", { name }));
};
</script>

<template>
  <div>
    <div
      v-if="connect.trustedDevices.length === 0"
      class="rounded-xl bg-on-surface/4 px-4 py-3 text-sm text-on-surface-variant"
    >
      {{ t("settings.connect.noTrustedDevices") }}
    </div>
    <div
      v-else
      class="rounded-xl bg-surface-panel border border-solid border-outline-variant/15 divide-y divide-outline-variant/10 overflow-hidden"
    >
      <div
        v-for="device in connect.trustedDevices"
        :key="device.id"
        class="flex items-center gap-3 px-3.5 py-2.5"
      >
        <IconLucideSmartphone
          v-if="device.type === 'mobile'"
          class="size-4 shrink-0 text-on-surface-variant"
        />
        <IconLucideLaptop v-else class="size-4 shrink-0 text-on-surface-variant" />
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span class="truncate text-sm font-medium">{{ device.name }}</span>
            <span
              class="shrink-0 rounded px-1.5 py-0.5 text-[11px] leading-none"
              :class="
                device.direction === 'mutual'
                  ? 'bg-primary/14 text-primary'
                  : 'bg-on-surface/8 text-on-surface-variant'
              "
            >
              {{ directionLabel(device.direction) }}
            </span>
            <span
              v-if="device.online"
              class="size-2 shrink-0 rounded-full bg-green-500"
              :title="t('settings.connect.online')"
            />
          </div>
          <div class="truncate text-xs text-on-surface-variant/75 tabular-nums">
            <span v-if="device.host && device.port" class="font-mono">
              {{ device.host }}:{{ device.port }} ·
            </span>
            {{ t("settings.connect.lastSeen", { time: formatTime(device.lastSeenAt) }) }}
          </div>
        </div>
        <SButton
          variant="ghost"
          size="small"
          class="text-on-surface-variant hover:!text-error"
          @click="revoke(device.id, device.name)"
        >
          <template #icon><IconLucideTrash2 /></template>
          {{ t("settings.connect.revoke") }}
        </SButton>
      </div>
    </div>
  </div>
</template>
