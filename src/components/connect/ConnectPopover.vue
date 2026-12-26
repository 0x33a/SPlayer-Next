<script setup lang="ts">
import type { ConnectDiscoveredDevice } from "@shared/types/connect";
import { useConnectStore } from "@/stores/connect";
import { useStatusStore } from "@/stores/status";
import IconLucideSpeaker from "~icons/lucide/speaker";
import IconLucideLaptop from "~icons/lucide/laptop";
import IconLucideSmartphone from "~icons/lucide/smartphone";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";
import IconLucideQrCode from "~icons/lucide/qr-code";
import IconLucideUnplug from "~icons/lucide/unplug";

withDefaults(
  defineProps<{
    /** 是否使用封面主题 */
    cover?: boolean;
  }>(),
  { cover: false },
);

const { t } = useI18n();
const connect = useConnectStore();
const status = useStatusStore();
const open = ref(false);
const refreshing = ref(false);

const buttonType = computed<"default" | "cover" | "primary">(() =>
  connect.isRemote ? "primary" : "default",
);

/** 打开弹窗时刷新局域网发现 */
watch(open, (value) => {
  if (value) void refresh();
});

const refresh = async (): Promise<void> => {
  refreshing.value = true;
  try {
    await connect.refreshDiscovery();
  } finally {
    refreshing.value = false;
  }
};

/**
 * 判断设备智能默认操作：
 * A 正在播放 → 接力转移；否则（含 B 在播且 A 空闲）→ 仅遥控
 */
const defaultMode = (): "control" | "transfer" =>
  !connect.isRemote && status.isPlaying ? "transfer" : "control";

/** 点击设备主区域：未配对则发起路径 A 一键配对，已配对则按智能默认连接 */
const onDeviceClick = (device: ConnectDiscoveredDevice): void => {
  if (!device.paired) {
    void connect.requestPairAndWait(device, () => {
      void connect.connectToDevice(device, defaultMode());
    });
    return;
  }
  void connect.connectToDevice(device, defaultMode()).then((ok) => {
    if (ok) open.value = false;
  });
};

/** 显式选择「仅遥控」或「接力播放」 */
const onConnectMode = (device: ConnectDiscoveredDevice, mode: "control" | "transfer"): void => {
  void connect.connectToDevice(device, mode).then((ok) => {
    if (ok) open.value = false;
  });
};

/** 打开 6 位配对码弹窗 */
const openPairDialog = (): void => {
  open.value = false;
  connect.pairCodeOpen = true;
};
</script>

<template>
  <SPopover
    v-model:open="open"
    trigger="click"
    side="top"
    :side-offset="12"
    :cover="cover"
    content-class="!p-0 w-76 overflow-hidden"
  >
    <template #trigger>
      <SButton
        :type="cover && !connect.isRemote ? 'cover' : buttonType"
        :variant="connect.isRemote ? 'tertiary' : 'ghost'"
        circle
        size="large"
        :class="connect.isRemote ? undefined : cover ? 'text-cover/50' : 'text-on-surface-variant'"
        :title="t('connect.title')"
      >
        <template #icon><IconLucideSpeaker /></template>
      </SButton>
    </template>

    <div class="flex flex-col">
      <!-- 顶部标题 -->
      <div
        class="flex items-center justify-between px-3.5 py-2.5 border-b border-b-solid border-b-on-surface/8"
      >
        <span class="text-sm font-semibold">{{ t("connect.title") }}</span>
        <div class="flex items-center gap-0.5">
          <SButton
            variant="ghost"
            circle
            size="small"
            :title="t('connect.pair.showCode')"
            @click="openPairDialog"
          >
            <template #icon><IconLucideQrCode /></template>
          </SButton>
          <SButton
            variant="ghost"
            circle
            size="small"
            :loading="refreshing"
            :title="t('connect.refresh')"
            @click="refresh"
          >
            <template #icon><IconLucideRefreshCw /></template>
          </SButton>
        </div>
      </div>

      <!-- 当前已连接设备 -->
      <div
        v-if="connect.isRemote && connect.targetDevice"
        class="flex items-center gap-2.5 bg-primary/10 px-3.5 py-2.5 border-b border-b-solid border-b-on-surface/8"
      >
        <IconLucideSpeaker class="size-4 shrink-0 text-primary" />
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm font-medium text-primary">
            {{ connect.targetDevice.name }}
          </div>
          <div class="text-xs text-on-surface-variant">
            {{
              connect.clientState.phase === "reconnecting"
                ? t("connect.reconnecting")
                : t("connect.activeRemote")
            }}
          </div>
        </div>
        <SButton variant="ghost" size="small" @click="connect.disconnect()">
          <template #icon><IconLucideUnplug /></template>
          {{ t("connect.disconnect") }}
        </SButton>
      </div>

      <!-- 局域网发现列表 -->
      <div class="max-h-72 overflow-y-auto p-2 flex flex-col gap-1">
        <div
          v-if="connect.discoveredDevices.length === 0"
          class="px-2 py-6 text-center text-xs text-on-surface-variant"
        >
          {{ t("connect.noDevices") }}
        </div>
        <div
          v-for="device in connect.discoveredDevices"
          :key="device.id"
          class="flex flex-col gap-1.5 rounded-lg px-2.5 py-2 transition-colors hover:bg-on-surface/5"
        >
          <button
            type="button"
            class="flex items-center gap-2.5 text-left bg-transparent border-0 p-0 cursor-pointer text-inherit"
            @click="onDeviceClick(device)"
          >
            <IconLucideSmartphone
              v-if="device.type === 'mobile'"
              class="size-4 shrink-0 text-on-surface-variant"
            />
            <IconLucideLaptop v-else class="size-4 shrink-0 text-on-surface-variant" />
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-medium">{{ device.name }}</div>
              <div class="truncate text-xs text-on-surface-variant/75 tabular-nums">
                {{ device.host }}:{{ device.port }} ·
                {{
                  device.paired
                    ? t("connect.paired")
                    : connect.pairingDeviceId === device.id && connect.pairVerifyCode
                      ? t("connect.pair.codeHint", { code: connect.pairVerifyCode })
                      : t("connect.unpaired")
                }}
              </div>
            </div>
          </button>

          <div
            v-if="device.paired && connect.targetDevice?.id !== device.id"
            class="flex items-center gap-1.5 pl-6"
          >
            <SButton size="small" variant="secondary" @click="onConnectMode(device, 'control')">
              {{ t("connect.modeControl") }}
            </SButton>
            <SButton
              size="small"
              type="primary"
              variant="secondary"
              @click="onConnectMode(device, 'transfer')"
            >
              {{ t("connect.modeTransfer") }}
            </SButton>
          </div>
        </div>
      </div>
    </div>
  </SPopover>
</template>
