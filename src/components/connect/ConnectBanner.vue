<script setup lang="ts">
import { useConnectStore } from "@/stores/connect";
import IconLucideSpeaker from "~icons/lucide/speaker";
import IconLucideLaptop from "~icons/lucide/laptop";
import IconLucideArrowLeftRight from "~icons/lucide/arrow-left-right";

const { t } = useI18n();
const connect = useConnectStore();

/** 当前主控制端（被控模式下取第一位） */
const primaryController = computed(() =>
  !connect.isRemote ? (connect.incomingControllers[0] ?? null) : null,
);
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
  <div
    v-else-if="primaryController"
    class="flex items-center justify-center gap-2.5 bg-primary/14 text-on-surface border-t border-t-solid border-t-primary/25 px-4 py-1 text-xs font-medium pointer-events-auto"
  >
    <IconLucideLaptop class="size-3.5 shrink-0 text-primary" />
    <span class="truncate">
      {{ t("connect.bannerControlledBy", { name: primaryController.name }) }}
    </span>
    <button
      type="button"
      class="inline-flex items-center gap-1 appearance-none outline-none rounded-md px-2 py-0.5 text-xs bg-primary/16 hover:bg-primary/24 text-primary border-0 cursor-pointer transition-colors"
      @click="connect.reverseConnect(primaryController)"
    >
      <IconLucideArrowLeftRight class="size-3" />
      {{ t("connect.reverseConnect") }}
    </button>
    <button
      type="button"
      class="appearance-none outline-none rounded-md px-2 py-0.5 text-xs bg-on-surface/8 hover:bg-on-surface/14 text-on-surface-variant border-0 cursor-pointer transition-colors"
      @click="connect.releaseController(primaryController.id)"
    >
      {{ t("connect.disconnect") }}
    </button>
  </div>
</template>
