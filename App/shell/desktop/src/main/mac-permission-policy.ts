/** Use the macOS product version, not the Darwin kernel version. */
export function permissionGuideForMacOS(version = process.getSystemVersion?.()) {
  const [major = 0, minor = 0] = (version ?? '').split('.').map(Number);
  const appPicker = major > 27 || (major === 27 && minor >= 3);
  const deviceControlPane = appPicker ? '系统与 App 保护覆盖' : major === 27 ? '设备控制与数据访问' : '辅助功能';
  return { appPicker, deviceControlPane };
}
