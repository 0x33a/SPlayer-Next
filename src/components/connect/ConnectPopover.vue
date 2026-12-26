<script setup lang="ts">
import type { ConnectDiscoveredDevice } from "@shared/types/connect";
import { useConnectStore } from "@/stores/connect";
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import IconLucideSpeaker from "~icons/lucide/speaker";
import IconLucideLaptop from "~icons/lucide/laptop";
import IconLucideSmartphone from "~icons/lucide/smartphone";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";
import IconLucideQrCode from "~icons/lucide/qr-code";
import IconLucideUnplug from "~icons/lucide/unplug";
import IconLucideSettings from "~icons/lucide/settings";
import IconLucideArrowLeftRight from "~icons/lucide/arrow-left-right";

withDefaults(
  defineProps<{
    /** 是否使用封面主题 */
    cover?: boolean;
  }>(),
  { cover: false },
);

const { t } = useI18n();
const connect = useConnectStore();
const settingsDialog = useSettingsDialog();
const open = ref(false);
const refreshing = ref(false);
const enabling = ref(false);
const confirmingReverseId = ref<string | null>(null);
const reversingId = ref<string | null>(null);

/** 原位反转确认自动复原时间（毫秒） */
const REVERSE_CONFIRM_TIMEOUT_MS = 6000;
let reverseConfirmTimer: number | null = null;

const buttonType = computed<"default" | "cover" | "primary">(() =>
  connect.isRemote ? "primary" : "default",
);

/** 当前是否正被其他设备遥控 */
const isControlledByOther = computed(
  () => !connect.isRemote && connect.incomingControllers.length > 0,
);

/** 过滤掉已在顶部活跃卡片展示的设备，避免列表重复显示同一台设备 */
const otherDevices = computed(() => {
  const hiddenIds = new Set<string>();
  if (connect.isRemote && connect.targetDevice) {
    hiddenIds.add(connect.targetDevice.id);
  }
  if (isControlledByOther.value) {
    for (const ctrl of connect.incomingControllers) hiddenIds.add(ctrl.id);
  }
  return connect.discoveredDevices.filter((device) => !hiddenIds.has(device.id));
});

/** 清理反转连接原位确认状态与自动复原计时器 */
const clearReverseConfirm = (): void => {
  if (reverseConfirmTimer !== null) {
    window.clearTimeout(reverseConfirmTimer);
    reverseConfirmTimer = null;
  }
  confirmingReverseId.value = null;
};

/**
 * 进入原位确认反转连接状态，超时后自动复原
 * @param deviceId - 待反转的控制端设备 ID
 */
const requestReverseConfirm = (deviceId: string): void => {
  clearReverseConfirm();
  confirmingReverseId.value = deviceId;
  reverseConfirmTimer = window.setTimeout(() => {
    reverseConfirmTimer = null;
    confirmingReverseId.value = null;
  }, REVERSE_CONFIRM_TIMEOUT_MS);
};

/**
 * 确认执行反转连接并在成功后关闭浮层
 * @param ctrl - 当前控制本机的设备信息
 */
const onReverseConnect = async (
  ctrl: (typeof connect.incomingControllers)[number],
): Promise<void> => {
  if (reversingId.value) return;
  reversingId.value = ctrl.id;
  try {
    const ok = await connect.reverseConnect(ctrl);
    if (ok) open.value = false;
  } finally {
    reversingId.value = null;
    clearReverseConfirm();
  }
};

/** 强制刷新动画最短展示时长（毫秒），避免瞬时结束缺少反馈 */
const MIN_REFRESH_SPIN_MS = 1800;

/** 打开弹窗时执行静默扫描，关闭时复原原位确认状态 */
watch(open, (value) => {
  if (value) void connect.refreshDiscovery(false);
  else clearReverseConfirm();
});

watch(
  () => connect.incomingControllers.map((item) => item.id).join(","),
  () => {
    if (
      confirmingReverseId.value &&
      !connect.incomingControllers.some((item) => item.id === confirmingReverseId.value)
    ) {
      clearReverseConfirm();
    }
  },
);

onBeforeUnmount(clearReverseConfirm);

/** 点击刷新按钮执行强制刷新，持续旋转图标给予扫描反馈 */
const forceRefresh = async (): Promise<void> => {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await Promise.all([
      connect.refreshDiscovery(true),
      new Promise<void>((resolve) => window.setTimeout(resolve, MIN_REFRESH_SPIN_MS)),
    ]);
  } finally {
    refreshing.value = false;
  }
};

/** 点击设备整行：未配对则打开配对码弹窗并同步发起握手，已配对则由 auto 模式自动判断接力或遥控 */
const onDeviceClick = (device: ConnectDiscoveredDevice): void => {
  if (!device.paired) {
    open.value = false;
    void connect.startPairingWithDevice(device, () => {
      void connect.connectToDevice(device, "auto");
    });
    return;
  }
  void connect.connectToDevice(device, "auto").then((ok) => {
    if (ok) open.value = false;
  });
};

/** 打开 6 位配对码弹窗 */
const openPairDialog = (): void => {
  open.value = false;
  connect.pairCodeOpen = true;
};

/** 跳转到 Connect 设置项 */
const openConnectSettings = (): void => {
  open.value = false;
  settingsDialog.show("services", "connectEnabled");
};

/** 一键启用本机服务并刷新发现 */
const enableService = async (): Promise<void> => {
  if (enabling.value) return;
  enabling.value = true;
  try {
    const ok = await connect.enableService();
    if (ok) await connect.refreshDiscovery(false);
  } finally {
    enabling.value = false;
  }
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
        class="relative"
        :class="connect.isRemote ? undefined : cover ? 'text-cover/50' : 'text-on-surface-variant'"
        :title="t('connect.title')"
      >
        <template #icon><IconLucideSpeaker /></template>
        <span
          v-if="isControlledByOther"
          class="pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full bg-green-500"
        />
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
            :title="t('connect.openSettings')"
            @click="openConnectSettings"
          >
            <template #icon><IconLucideSettings /></template>
          </SButton>
          <SButton
            variant="ghost"
            circle
            size="small"
            :aria-busy="refreshing"
            :title="t('connect.refresh')"
            @click="forceRefresh"
          >
            <template #icon>
              <IconLucideRefreshCw :class="{ 'animate-spin': refreshing }" />
            </template>
          </SButton>
        </div>
      </div>

      <!-- 本机服务未启用提示条 -->
      <div
        v-if="!connect.serverStatus.listening"
        class="flex items-center gap-2.5 bg-on-surface/4 px-3.5 py-2.5 border-b border-b-solid border-b-on-surface/8"
      >
        <span class="min-w-0 flex-1 text-xs leading-snug text-on-surface-variant">
          {{ t("connect.popoverServiceOff") }}
        </span>
        <SButton
          type="primary"
          variant="secondary"
          size="small"
          class="shrink-0"
          :loading="enabling"
          @click="enableService"
        >
          {{ t("connect.enableNow") }}
        </SButton>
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
          <div class="truncate text-xs text-on-surface-variant tabular-nums">
            {{ connect.targetDevice.host }}:{{ connect.targetDevice.port }} ·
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

      <!-- 当前正在控制本机的设备（支持一键反转连接） -->
      <div
        v-for="ctrl in isControlledByOther ? connect.incomingControllers : []"
        :key="`ctrl-${ctrl.id}`"
        class="flex flex-col gap-2 bg-primary/8 px-3.5 py-2.5 border-b border-b-solid border-b-on-surface/8"
      >
        <div class="flex items-center gap-2.5">
          <div class="relative shrink-0">
            <IconLucideSmartphone v-if="ctrl.type === 'mobile'" class="size-4 text-primary" />
            <IconLucideLaptop v-else class="size-4 text-primary" />
            <span class="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full bg-green-500" />
          </div>
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm font-medium text-primary">
              {{ ctrl.name }}
            </div>
            <div class="truncate text-xs text-on-surface-variant tabular-nums">
              <template v-if="ctrl.host && ctrl.port">{{ ctrl.host }}:{{ ctrl.port }} ·</template>
              {{ t("connect.controlledByLabel") }}
            </div>
          </div>
        </div>
        <div class="flex items-center gap-1.5 pl-6">
          <template v-if="confirmingReverseId === ctrl.id">
            <SButton
              type="primary"
              size="small"
              :loading="reversingId === ctrl.id"
              @click="onReverseConnect(ctrl)"
            >
              <template #icon><IconLucideArrowLeftRight /></template>
              {{ t("connect.confirmReverse") }}
            </SButton>
            <SButton
              variant="ghost"
              size="small"
              :disabled="reversingId === ctrl.id"
              @click="clearReverseConfirm"
            >
              {{ t("connect.cancelReverse") }}
            </SButton>
          </template>
          <template v-else>
            <SButton
              type="primary"
              variant="secondary"
              size="small"
              @click="requestReverseConfirm(ctrl.id)"
            >
              <template #icon><IconLucideArrowLeftRight /></template>
              {{ t("connect.reverseConnect") }}
            </SButton>
            <SButton variant="ghost" size="small" @click="connect.releaseController(ctrl.id)">
              <template #icon><IconLucideUnplug /></template>
              {{ t("connect.disconnect") }}
            </SButton>
          </template>
        </div>
      </div>

      <!-- 局域网发现列表（已去重） -->
      <div
        v-if="otherDevices.length > 0 || (!connect.isRemote && !isControlledByOther)"
        class="max-h-72 overflow-y-auto p-2 flex flex-col gap-1"
      >
        <div
          v-if="otherDevices.length === 0"
          class="px-2 py-6 text-center text-xs text-on-surface-variant"
        >
          {{ refreshing ? t("connect.scanning") : t("connect.noDevices") }}
        </div>
        <div
          v-for="device in otherDevices"
          :key="device.id"
          class="rounded-lg overflow-hidden px-2.5 py-2 transition-colors hover:bg-on-surface/5"
          :class="device.paired && device.online === false ? 'opacity-65' : undefined"
        >
          <button
            type="button"
            class="flex w-full items-center gap-2.5 text-left bg-transparent border-0 p-0 appearance-none outline-none cursor-pointer text-inherit"
            @click="onDeviceClick(device)"
          >
            <div class="relative shrink-0">
              <IconLucideSmartphone
                v-if="device.type === 'mobile'"
                class="size-4 text-on-surface-variant"
              />
              <IconLucideLaptop v-else class="size-4 text-on-surface-variant" />
              <span
                class="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full"
                :class="device.online === false ? 'bg-on-surface-variant/45' : 'bg-green-500'"
              />
            </div>
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-medium">{{ device.name }}</div>
              <div
                class="flex items-center justify-between gap-2 text-xs text-on-surface-variant/75"
              >
                <span class="truncate font-mono tabular-nums">
                  {{ device.host }}:{{ device.port }}
                </span>
                <span class="shrink-0">
                  {{
                    device.paired
                      ? `${t("connect.paired")} · ${device.online === false ? t("connect.offline") : t("connect.online")}`
                      : connect.pairingDeviceId === device.id &&
                          connect.pairingHandshakeState === "waiting"
                        ? t("connect.pair.handshakeWaitingShort")
                        : t("connect.unpaired")
                  }}
                </span>
              </div>
            </div>
          </button>
        </div>
      </div>
    </div>
  </SPopover>
</template>
