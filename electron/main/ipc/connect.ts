import { ipcMain } from "electron";
import type {
  ConnectCommandPayload,
  ConnectDiscoveredDevice,
  ConnectPairWithCodeInput,
  ConnectTrackUnavailableEvent,
} from "@shared/types/connect";
import {
  cancelPairCode,
  connectClient,
  generatePairCode,
  getConnectStatus,
  getDiscoveredDevices,
  getTrustedDevices,
  notifyConnectQueueChanged,
  refreshConnectDiscovery,
  releaseController,
  reportTrackUnavailable,
  respondPairRequest,
  restartConnectServer,
  revokeTrustedDevice,
  sendConnectCommand,
} from "@main/services/connect";

/** 注册 SPlayer Connect 相关 IPC 接口 */
export const registerConnectIpc = (): void => {
  ipcMain.handle("connect:getStatus", () => getConnectStatus());
  ipcMain.handle("connect:restart", () => restartConnectServer());
  ipcMain.handle("connect:getDevices", () => getDiscoveredDevices());
  ipcMain.handle("connect:refreshDiscovery", (_e, force?: boolean) =>
    refreshConnectDiscovery(Boolean(force)),
  );
  ipcMain.handle("connect:getTrustedDevices", () => getTrustedDevices());
  ipcMain.handle("connect:revokeDevice", (_e, deviceId: string) => {
    revokeTrustedDevice(deviceId);
  });
  ipcMain.handle(
    "connect:releaseController",
    (_e, deviceId: string, reason: "reverse" | "disconnect" = "disconnect") => {
      releaseController(deviceId, reason);
    },
  );
  ipcMain.handle("connect:generatePairCode", () => generatePairCode());
  ipcMain.handle("connect:cancelPairCode", () => cancelPairCode());
  ipcMain.handle("connect:respondPairRequest", (_e, requestId: string, approved: boolean) => {
    respondPairRequest(requestId, approved);
  });
  ipcMain.handle("connect:requestPair", (_e, device: ConnectDiscoveredDevice) =>
    connectClient.requestPair(device),
  );
  ipcMain.handle(
    "connect:confirmPairRequest",
    (_e, device: ConnectDiscoveredDevice, requestId: string) =>
      connectClient.confirmPairRequest(device, requestId),
  );
  ipcMain.handle("connect:pairWithCode", (_e, input: ConnectPairWithCodeInput) =>
    connectClient.pairWithCode(input),
  );
  ipcMain.handle("connect:connectToDevice", (_e, device: ConnectDiscoveredDevice) =>
    connectClient.connectToDevice(device),
  );
  ipcMain.handle("connect:disconnect", () => connectClient.disconnect());
  ipcMain.handle("connect:getClientState", () => connectClient.getState());
  ipcMain.handle("connect:sendCommand", (_e, command: ConnectCommandPayload) =>
    sendConnectCommand(command),
  );
  ipcMain.handle("connect:fetchRemoteQueue", (_e, offset?: number, limit?: number) =>
    connectClient.fetchRemoteQueue(offset, limit),
  );
  ipcMain.handle("connect:fetchRemoteLyrics", () => connectClient.fetchRemoteLyrics());
  ipcMain.handle("connect:fetchRemoteState", () => connectClient.fetchRemoteState());
  ipcMain.handle("connect:fetchDeviceInfo", (_e, host: string, port: number) =>
    connectClient.fetchDeviceInfo(host, port),
  );
  ipcMain.on("connect:reportTrackUnavailable", (_e, event: ConnectTrackUnavailableEvent) => {
    reportTrackUnavailable(event);
  });
  ipcMain.on("connect:notifyQueueChanged", (_e, total: number, currentIndex: number) => {
    notifyConnectQueueChanged(total, currentIndex);
  });
};
