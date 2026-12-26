<script setup lang="ts">
import { useConnectStore } from "@/stores/connect";
import IconLucideSpeaker from "~icons/lucide/speaker";

const { t } = useI18n();
const connect = useConnectStore();
</script>

<template>
  <div
    v-if="connect.isRemote && connect.targetDevice"
    class="flex items-center justify-center gap-2.5 bg-primary text-on-primary px-4 py-1 text-xs font-medium pointer-events-auto"
  >
    <IconLucideSpeaker class="size-3.5 shrink-0" />
    <span class="truncate">
      {{
        connect.clientState.phase === "reconnecting"
          ? t("connect.bannerReconnecting", { name: connect.targetDevice.name })
          : t("connect.bannerPlayingOn", { name: connect.targetDevice.name })
      }}
    </span>
    <button
      type="button"
      class="ml-1 appearance-none outline-none rounded-md px-2 py-0.5 text-xs bg-white/18 hover:bg-white/28 text-inherit border-0 cursor-pointer transition-colors"
      @click="connect.disconnect()"
    >
      {{ t("connect.disconnect") }}
    </button>
  </div>
</template>
