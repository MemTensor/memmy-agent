export const zhCNSidebarMobileConnectMessages = {
  "settings.remote.connectMobile": "连接移动端",
  "settings.remote.compactToggle": "允许锁屏远程",
  "settings.remote.compactHint": "锁屏后继续接收 IM 任务",
  "settings.remote.preferenceError": "无法读取或保存设置，请重试"
} as const;

export const enUSSidebarMobileConnectMessages = {
  "settings.remote.connectMobile": "Connect mobile",
  "settings.remote.compactToggle": "Allow remote access while locked",
  "settings.remote.compactHint": "Keep receiving IM tasks while locked",
  "settings.remote.preferenceError": "Could not load or save this setting. Please try again."
} satisfies Record<keyof typeof zhCNSidebarMobileConnectMessages, string>;
