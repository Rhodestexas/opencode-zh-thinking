import { Plugin } from "@opencode/plugin/tui"
import { ChineseMode } from "./rpc.ts"

export default Plugin.define({
  id: "chinese-mode.tui",
  setup(context) {
    const api = context.client.rpc(ChineseMode)
    context.keymap.layer(() => ({
      commands: [{
        id: "chinese-mode.settings",
        title: "中文模式：查看设置（/zh help 查看用法）",
        palette: true,
        slash: { name: "zh", arguments: true },
        run: async (input) => {
          // 从命令面板打开时只查看，不意外改变总开关。
          const action = input?.trim().replace(/^\/zh(?:\s+|$)/, "") || "status"
          try {
            const { message, error } = await api.apply({ action }) as { message: string; error: boolean }
            context.ui.toast.show({
              message,
              variant: error ? "error" : "info",
              duration: message.includes("\n") ? 12000 : 5000,
            })
          } catch {
            context.ui.toast.show({ message: "无法连接中文模式插件，请确认已更新整个插件目录。", variant: "error" })
          }
        },
      }],
    }))
  },
})
