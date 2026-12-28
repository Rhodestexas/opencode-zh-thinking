import { Rpc } from "@opencode/plugin/rpc"

// 终端和服务端共享命令协议，远程连接时设置也写入服务端。
export const ChineseMode = Rpc.define({
  id: "chinese-mode",
  methods: {
    apply: {
      input: {
        type: "object",
        properties: { action: { type: "string" } },
        required: ["action"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { message: { type: "string" }, error: { type: "boolean" } },
        required: ["message", "error"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
