import os from 'node:os'
import path from 'node:path'

/** 插件 ID：同时用作本地数据目录名（`~/.orca/plugin-data/wx-qq-bridge/`）。 */
export const PLUGIN_ID = 'wx-qq-bridge'

/** 返回插件数据目录下的路径，例如 `getPluginDataPath('inbox')`。 */
export function getPluginDataPath(...segments: string[]): string {
  return path.join(os.homedir(), '.orca', 'plugin-data', PLUGIN_ID, ...segments)
}
