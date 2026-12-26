<script setup lang="ts">
import { renderSVG } from "uqr";
import { useConnectStore } from "@/stores/connect";
import { useCopyText } from "@/composables/useCopyText";
import { toast } from "@/composables/useToast";
import IconLucideCopy from "~icons/lucide/copy";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";

const { t } = useI18n();
const { copy } = useCopyText();
const connect = useConnectStore();

const activeTab = ref<"show" | "enter">("show");
const inputHost = ref("");
const inputPort = ref("14560");
const inputCode = ref("");
const inputUri = ref("");
const submitting = ref(false);
const remainingSec = ref(0);
let tickTimer: number | null = null;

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

/** 提交配对码完成配对 */
const submitCode = async (): Promise<void> => {
  const host = inputHost.value.trim();
  const port = Number(inputPort.value);
  const code = inputCode.value.trim();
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
    toast.error(error instanceof Error ? error.message : t("connect.pair.failed"));
  } finally {
    submitting.value = false;
  }
};

watch(
  () => connect.pairCodeOpen,
  (open) => {
    if (open) {
      syncCountdown();
      if (tickTimer === null) {
        tickTimer = window.setInterval(syncCountdown, 1000);
      }
      if (!connect.pairCodeInfo && connect.serverStatus.listening) {
        void regenerate();
      }
    } else {
      if (tickTimer !== null) {
        window.clearInterval(tickTimer);
        tickTimer = null;
      }
      void connect.cancelPairCode();
    }
  },
);

onBeforeUnmount(() => {
  if (tickTimer !== null) window.clearInterval(tickTimer);
});
</script>

<template>
  <SDialog v-model:open="connect.pairCodeOpen" :title="t('connect.pair.dialogTitle')" width="420px">
    <div class="flex flex-col gap-4">
      <div class="flex rounded-lg bg-on-surface/6 p-1 gap-1">
        <button
          type="button"
          class="flex-1 rounded-md py-1.5 text-sm font-medium transition-colors"
          :class="
            activeTab === 'show'
              ? 'bg-surface-panel text-on-surface shadow-sm'
              : 'text-on-surface-variant hover:text-on-surface'
          "
          @click="activeTab = 'show'"
        >
          {{ t("connect.pair.tabShow") }}
        </button>
        <button
          type="button"
          class="flex-1 rounded-md py-1.5 text-sm font-medium transition-colors"
          :class="
            activeTab === 'enter'
              ? 'bg-surface-panel text-on-surface shadow-sm'
              : 'text-on-surface-variant hover:text-on-surface'
          "
          @click="activeTab = 'enter'"
        >
          {{ t("connect.pair.tabEnter") }}
        </button>
      </div>

      <!-- 展示本机配对码与二维码 -->
      <div v-if="activeTab === 'show'" class="flex flex-col items-center gap-3">
        <template v-if="connect.pairCodeInfo && remainingSec > 0">
          <div class="rounded-xl bg-white p-2.5 shadow-sm">
            <img :src="qrDataUrl" alt="Connect QR" class="block size-44" />
          </div>
          <div class="flex items-center gap-2">
            <span class="text-2xl font-bold tracking-[0.28em] tabular-nums">
              {{ connect.pairCodeInfo.code }}
            </span>
            <SButton variant="ghost" circle size="small" @click="copy(connect.pairCodeInfo.code)">
              <template #icon><IconLucideCopy /></template>
            </SButton>
          </div>
          <div class="text-xs text-on-surface-variant tabular-nums">
            {{ connect.pairCodeInfo.host }}:{{ connect.pairCodeInfo.port }} ·
            {{ t("connect.pair.expiresIn", { seconds: remainingSec }) }}
          </div>
        </template>
        <div v-else class="py-8 text-center text-sm text-on-surface-variant">
          {{
            connect.serverStatus.listening
              ? t("connect.pair.expired")
              : t("settings.connect.stopped")
          }}
        </div>
        <SButton
          type="primary"
          variant="secondary"
          size="small"
          :disabled="!connect.serverStatus.listening"
          @click="regenerate"
        >
          <template #icon><IconLucideRefreshCw /></template>
          {{ t("connect.pair.regenerate") }}
        </SButton>
      </div>

      <!-- 输入对方配对码 -->
      <div v-else class="flex flex-col gap-3">
        <label class="flex flex-col gap-1 text-xs text-on-surface-variant">
          <span>{{ t("connect.pair.uriLabel") }}</span>
          <input
            v-model="inputUri"
            type="text"
            class="rounded-lg border border-solid border-outline-variant/25 bg-on-surface/5 px-3 py-2 text-sm text-on-surface outline-none focus:border-primary"
            placeholder="splayer-connect://pair?..."
            @blur="applyPairUri"
          />
        </label>
        <div class="flex gap-2">
          <label class="flex flex-1 flex-col gap-1 text-xs text-on-surface-variant">
            <span>{{ t("connect.pair.hostLabel") }}</span>
            <input
              v-model="inputHost"
              type="text"
              class="rounded-lg border border-solid border-outline-variant/25 bg-on-surface/5 px-3 py-2 text-sm text-on-surface outline-none focus:border-primary tabular-nums"
              placeholder="192.168.1.x"
            />
          </label>
          <label class="flex w-24 flex-col gap-1 text-xs text-on-surface-variant">
            <span>{{ t("connect.pair.portLabel") }}</span>
            <input
              v-model="inputPort"
              type="text"
              class="rounded-lg border border-solid border-outline-variant/25 bg-on-surface/5 px-3 py-2 text-sm text-on-surface outline-none focus:border-primary tabular-nums"
              placeholder="14560"
            />
          </label>
        </div>
        <label class="flex flex-col gap-1 text-xs text-on-surface-variant">
          <span>{{ t("connect.pair.codeLabel") }}</span>
          <input
            v-model="inputCode"
            type="text"
            maxlength="6"
            class="rounded-lg border border-solid border-outline-variant/25 bg-on-surface/5 px-3 py-2 text-center text-lg font-semibold tracking-[0.25em] text-on-surface outline-none focus:border-primary tabular-nums"
            placeholder="000000"
          />
        </label>
        <SButton type="primary" :loading="submitting" @click="submitCode">
          {{ t("connect.pair.confirm") }}
        </SButton>
      </div>
    </div>
  </SDialog>
</template>
