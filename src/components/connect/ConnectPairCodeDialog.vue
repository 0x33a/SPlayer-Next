<script setup lang="ts">
import { renderSVG } from "uqr";
import { parseConnectHost } from "@shared/utils/connectHost";
import { useConnectStore } from "@/stores/connect";
import { useCopyText } from "@/composables/useCopyText";
import { toast } from "@/composables/useToast";
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import IconLucideCopy from "~icons/lucide/copy";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";

const { t } = useI18n();
const { copy } = useCopyText();
const connect = useConnectStore();
const settingsDialog = useSettingsDialog();

const activeTab = ref<string>("show");
const inputHost = ref("");
const inputPort = ref("14560");
const inputCode = ref("");
const inputUri = ref("");
const targetCode = ref("");
const submitting = ref(false);
const enabling = ref(false);
const remainingSec = ref(0);
const targetRemainingSec = ref(0);
let tickTimer: number | null = null;

/** 配对弹窗分段标签项 */
const tabs = computed(() => [
  { key: "show", label: t("connect.pair.tabShow") },
  { key: "enter", label: t("connect.pair.tabEnter") },
]);

/** 握手是否已中止（被拒绝、过期或出错），中止时将重发请求提升为主操作 */
const isHandshakeStopped = computed(() =>
  ["rejected", "expired", "error"].includes(connect.pairingHandshakeState),
);

/** 弹窗标题：针对局域网设备握手时显示目标设备名 */
const dialogTitle = computed(() =>
  connect.pairingTarget
    ? t("connect.pair.pairWithDeviceTitle", { name: connect.pairingTarget.name })
    : t("connect.pair.dialogTitle"),
);

/** 仅保留最多 6 位数字配对码 */
watch(inputCode, (value) => {
  const digits = value.replace(/\D/g, "").slice(0, 6);
  if (digits !== value) inputCode.value = digits;
});
watch(targetCode, (value) => {
  const digits = value.replace(/\D/g, "").slice(0, 6);
  if (digits !== value) targetCode.value = digits;
});

/** 二维码 SVG Data URL */
const qrDataUrl = computed(() => {
  const payload = connect.pairCodeInfo?.qrPayload;
  if (!payload) return "";
  const svg = renderSVG(payload, {
    ecc: "M",
    border: 1,
    pixelSize: 6,
    whiteColor: "#ffffff",
    blackColor: "#000000",
  });
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
});

/** 更新 60s 倒计时 */
const syncCountdown = (): void => {
  const expiresAt = connect.pairCodeInfo?.expiresAt ?? 0;
  remainingSec.value = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  const targetExpiresAt = connect.pairingExpiresAt;
  targetRemainingSec.value = Math.max(0, Math.ceil((targetExpiresAt - Date.now()) / 1000));
};

/** 刷新配对码 */
const regenerate = async (): Promise<void> => {
  if (!connect.serverStatus.listening) {
    toast.warning(t("settings.connect.stopped"));
    return;
  }
  await connect.generatePairCode();
  syncCountdown();
};

/** 一键启用本机服务并立即生成配对码 */
const enableAndGenerate = async (): Promise<void> => {
  if (enabling.value) return;
  enabling.value = true;
  try {
    const ok = await connect.enableService();
    if (ok) await regenerate();
  } finally {
    enabling.value = false;
  }
};

/** 关闭配对弹窗并跳转到 Connect 设置项 */
const openConnectSettings = (): void => {
  connect.pairCodeOpen = false;
  settingsDialog.show("services", "connectEnabled");
};

/** 解析 splayer-connect://pair?... 粘贴内容 */
const applyPairUri = (): void => {
  const raw = inputUri.value.trim();
  if (!raw) return;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "splayer-connect:") return;
    const host = parsed.searchParams.get("host");
    const port = parsed.searchParams.get("port");
    const code = parsed.searchParams.get("code");
    if (host) inputHost.value = host;
    if (port) inputPort.value = port;
    if (code) inputCode.value = code;
  } catch {
    toast.warning(t("connect.pair.invalidUri"));
  }
};

/** 规范化主机地址输入，自动剥离协议前缀并同步内嵌端口 */
const normalizeHostInput = (): void => {
  const raw = inputHost.value.trim();
  if (!raw) return;
  const parsed = parseConnectHost(raw);
  if (!parsed) return;
  inputHost.value = parsed.host;
  if (parsed.port !== undefined) inputPort.value = String(parsed.port);
};

/** 提交配对码完成配对 */
const submitCode = async (): Promise<void> => {
  const parsedHost = parseConnectHost(inputHost.value);
  if (!parsedHost) {
    toast.warning(t("connect.pair.invalidInput"));
    return;
  }
  const host = parsedHost.host;
  const port = parsedHost.port ?? Number(inputPort.value);
  const code = inputCode.value.trim();
  inputHost.value = host;
  if (parsedHost.port !== undefined) inputPort.value = String(parsedHost.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !/^\d{6}$/.test(code)) {
    toast.warning(t("connect.pair.invalidInput"));
    return;
  }
  submitting.value = true;
  try {
    const res = await connect.pairWithCode({ host, port, code });
    if (res.status === "approved") {
      toast.success(t("connect.pair.success", { name: res.device.name }));
      connect.pairCodeOpen = false;
      inputCode.value = "";
      inputUri.value = "";
    } else if (res.status === "locked") {
      toast.error(t("connect.pair.locked"));
    } else if (res.status === "expired") {
      toast.warning(t("connect.pair.expired"));
    } else if (res.status === "invalid") {
      toast.error(t("connect.pair.invalidRemaining", { count: res.remainingAttempts }));
    } else {
      toast.error(t("connect.pair.failed"));
    }
  } catch (error) {
    toast.error(connect.formatConnectError(error, t("connect.pair.failed")));
  } finally {
    submitting.value = false;
  }
};

/** 提交针对已发现设备的 6 位握手配对码 */
const submitTargetCode = async (): Promise<void> => {
  const code = targetCode.value.trim();
  if (!/^\d{6}$/.test(code)) {
    toast.warning(t("connect.pair.invalidCodeOnly"));
    return;
  }
  submitting.value = true;
  try {
    const res = await connect.submitTargetPairCode(code);
    if (res.status === "approved") {
      targetCode.value = "";
    } else if (res.status === "locked") {
      toast.error(t("connect.pair.locked"));
    } else if (res.status === "rejected") {
      toast.warning(t("connect.pair.rejected"));
    } else if (res.status === "expired") {
      toast.warning(t("connect.pair.expired"));
    } else if (res.status === "invalid") {
      toast.error(t("connect.pair.invalidRemaining", { count: res.remainingAttempts }));
    } else {
      toast.error(t("connect.pair.failed"));
    }
  } catch (error) {
    toast.error(connect.formatConnectError(error, t("connect.pair.failed")));
  } finally {
    submitting.value = false;
  }
};

/** 重新向当前目标设备发送握手配对请求 */
const resendTargetRequest = async (): Promise<void> => {
  const device = connect.pairingTarget;
  if (!device) return;
  targetCode.value = "";
  await connect.startPairingWithDevice(device);
  syncCountdown();
};

watch(
  () => connect.pairCodeOpen,
  (open) => {
    if (open) {
      syncCountdown();
      if (tickTimer === null) {
        tickTimer = window.setInterval(syncCountdown, 1000);
      }
      if (!connect.pairingTarget && !connect.pairCodeInfo && connect.serverStatus.listening) {
        void regenerate();
      }
    } else {
      if (tickTimer !== null) {
        window.clearInterval(tickTimer);
        tickTimer = null;
      }
      targetCode.value = "";
      if (connect.pairingTarget) {
        connect.cancelTargetPairing();
      } else {
        void connect.cancelPairCode();
      }
    }
  },
);

onBeforeUnmount(() => {
  if (tickTimer !== null) window.clearInterval(tickTimer);
});
</script>

<template>
  <SDialog v-model:open="connect.pairCodeOpen" :title="dialogTitle" width="420px">
    <!-- 面向已发现设备的握手 + 6 位配对码视图 -->
    <div v-if="connect.pairingTarget" class="flex flex-col gap-3.5">
      <div class="flex flex-col gap-1 rounded-xl bg-on-surface/4 px-3.5 py-2.5">
        <div class="text-xs text-on-surface-variant font-mono tabular-nums">
          {{ connect.pairingTarget.host }}:{{ connect.pairingTarget.port }}
        </div>
        <div
          class="text-xs leading-relaxed"
          :class="
            connect.pairingHandshakeState === 'error'
              ? 'text-error'
              : connect.pairingHandshakeState === 'rejected' ||
                  connect.pairingHandshakeState === 'expired'
                ? 'text-amber-500'
                : 'text-on-surface-variant'
          "
          :role="connect.pairingHandshakeState === 'error' ? 'alert' : undefined"
        >
          <template v-if="connect.pairingHandshakeState === 'sending'">
            {{ t("connect.pair.handshakeSending") }}
          </template>
          <template v-else-if="connect.pairingHandshakeState === 'waiting'">
            {{ t("connect.pair.handshakeWaiting", { seconds: targetRemainingSec }) }}
          </template>
          <template v-else-if="connect.pairingHandshakeState === 'rejected'">
            {{ t("connect.pair.rejected") }}
          </template>
          <template v-else-if="connect.pairingHandshakeState === 'expired'">
            {{ t("connect.pair.expired") }}
          </template>
          <template v-else-if="connect.pairingHandshakeState === 'error'">
            {{ connect.pairingError || t("connect.pair.failed") }}
          </template>
        </div>
      </div>

      <p class="m-0 text-xs leading-relaxed text-on-surface-variant">
        {{ t("connect.pair.handshakeGuide") }}
      </p>

      <SFormItem :label="t('connect.pair.codeLabel')">
        <SInput v-model="targetCode" clearable placeholder="000000" />
      </SFormItem>

      <div class="flex gap-2.5 pt-1">
        <SButton
          class="flex-1"
          :type="isHandshakeStopped ? 'primary' : 'default'"
          :variant="isHandshakeStopped ? 'filled' : 'secondary'"
          @click="resendTargetRequest"
        >
          <template #icon><IconLucideRefreshCw /></template>
          {{ t("connect.pair.resendRequest") }}
        </SButton>
        <SButton
          class="flex-1"
          :type="isHandshakeStopped ? 'default' : 'primary'"
          :variant="isHandshakeStopped ? 'secondary' : 'filled'"
          :loading="submitting"
          @click="submitTargetCode"
        >
          {{ t("connect.pair.confirm") }}
        </SButton>
      </div>
    </div>

    <div v-else class="flex flex-col gap-4">
      <STabs v-model="activeTab" :tabs="tabs" type="segment" />

      <!-- 展示本机配对码与二维码 -->
      <div v-if="activeTab === 'show'" class="flex flex-col items-center gap-3">
        <div
          v-if="!connect.serverStatus.listening"
          class="flex w-full flex-col items-center gap-3 rounded-xl bg-on-surface/4 px-5 py-6 text-center"
        >
          <div class="text-sm font-medium text-on-surface">
            {{ t("connect.serviceOffTitle") }}
          </div>
          <p class="m-0 text-xs leading-relaxed text-on-surface-variant">
            {{ t("connect.serviceOffDesc") }}
          </p>
          <div class="flex w-full gap-2 pt-1">
            <SButton class="flex-1" variant="ghost" @click="openConnectSettings">
              {{ t("connect.openSettings") }}
            </SButton>
            <SButton class="flex-1" type="primary" :loading="enabling" @click="enableAndGenerate">
              {{ t("connect.enableAndGenerate") }}
            </SButton>
          </div>
        </div>
        <template v-else>
          <template v-if="connect.pairCodeInfo && remainingSec > 0">
            <div class="rounded-xl bg-white p-2.5 shadow-sm">
              <img :src="qrDataUrl" alt="Connect QR" class="block size-44" />
            </div>
            <div class="flex items-center gap-2">
              <span class="font-mono text-2xl font-bold tracking-[0.28em] tabular-nums">
                {{ connect.pairCodeInfo.code }}
              </span>
              <SButton variant="ghost" circle size="small" @click="copy(connect.pairCodeInfo.code)">
                <template #icon><IconLucideCopy /></template>
              </SButton>
            </div>
            <div
              class="flex items-center justify-center gap-3 text-xs text-on-surface-variant tabular-nums"
            >
              <span class="font-mono">
                {{ connect.pairCodeInfo.host }}:{{ connect.pairCodeInfo.port }}
              </span>
              <span>{{ t("connect.pair.expiresIn", { seconds: remainingSec }) }}</span>
            </div>
          </template>
          <div
            v-else
            class="w-full rounded-xl bg-on-surface/4 py-8 text-center text-sm text-on-surface-variant"
          >
            {{ t("connect.pair.expired") }}
          </div>
          <SButton type="primary" variant="secondary" size="small" @click="regenerate">
            <template #icon><IconLucideRefreshCw /></template>
            {{ t("connect.pair.regenerate") }}
          </SButton>
        </template>
      </div>

      <!-- 输入对方配对码 -->
      <div v-else class="flex flex-col gap-3">
        <SFormItem :label="t('connect.pair.uriLabel')">
          <SInput
            v-model="inputUri"
            clearable
            placeholder="splayer-connect://pair?..."
            @blur="applyPairUri"
          />
        </SFormItem>
        <div class="flex gap-2.5">
          <SFormItem class="flex-1 min-w-0" :label="t('connect.pair.hostLabel')">
            <SInput v-model="inputHost" placeholder="192.168.1.x" @blur="normalizeHostInput" />
          </SFormItem>
          <SFormItem class="w-28 shrink-0" :label="t('connect.pair.portLabel')">
            <SInput v-model="inputPort" placeholder="14560" />
          </SFormItem>
        </div>
        <SFormItem :label="t('connect.pair.codeLabel')">
          <SInput v-model="inputCode" clearable placeholder="000000" />
        </SFormItem>
        <SButton type="primary" :loading="submitting" @click="submitCode">
          {{ t("connect.pair.confirm") }}
        </SButton>
      </div>
    </div>
  </SDialog>
</template>
