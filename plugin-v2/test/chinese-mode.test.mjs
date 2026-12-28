import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'

it('V2 命令直接反馈，按区域控制注入，查询不写文件', async t => {
  // 测试在独立进程内运行，确保插件绝不会写入真实用户目录。
  const home = mkdtempSync(join(tmpdir(), 'zh-mode-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  process.env.HOME = process.env.USERPROFILE = home
  assert.equal(homedir(), home)
  const file = join(home, '.config', 'opencode', 'chinese-mode.json')
  const { default: plugin } = await import('../chinese-mode/index.ts')
  const messages = []
  let command, inject, rpc
  await plugin.setup({
    rpc: { register: (_contract, methods) => { rpc = methods } },
    command: { transform: fn => fn({ add: spec => { command = spec } }) },
    session: {
      hook: (name, fn) => { assert.equal(name, 'context'); inject = fn },
      prompt: () => assert.fail('本地命令不应发起模型请求'),
      synthetic: async msg => { messages.push(msg) },
    },
  })
  assert.equal(command.name, 'chinese')
  async function run(text) {
    const count = messages.length
    await command.execute({ sessionID: 'test', delivery: 'steer', prompt: { text } })
    assert.equal(messages.length, count + 1)
    const msg = messages.at(-1)
    assert.equal(msg.resume, false)
    assert.equal(msg.sessionID, 'test')
    assert.equal(msg.description, msg.text)
    return msg.text
  }
  function instructions() {
    const system = []
    inject({ system })
    return system.map(part => part.text).join('\n')
  }
  assert.match(await run('status'), /已开启/)
  assert.match(await run('help'), /reply-on/)
  assert.match(await run('unknown'), /未知参数/)
  assert.equal(existsSync(file), false)
  await run('reply-off')
  assert.doesNotMatch(instructions(), /回复始终/)
  assert.match(instructions(), /思考语言纪律/)
  await run('thinking-off')
  assert.equal(instructions(), '')
  await run('tools-on')
  assert.match(instructions(), /工具调用/)
  await run('off')
  assert.equal(instructions(), '')
  await run('reply-on')
  assert.match(instructions(), /回复始终/)
  await run('thinking-on')
  await run('enhanced-off')
  assert.doesNotMatch(instructions(), /思考语言纪律/)
  await run('reset')
  const saved = readFileSync(file, 'utf8')
  assert.deepEqual(JSON.parse(saved), { enabled: true, reply: true, thinking: true, tools: false, enhanced: true })
  const prior = statSync(file, { bigint: true }).mtimeNs
  await run('status')
  await run('on')
  assert.equal(statSync(file, { bigint: true }).mtimeNs, prior)
  assert.match(await run(''), /已关闭/)
  writeFileSync(file, '{')
  await run('status')
  assert.equal(readFileSync(file, 'utf8'), '{')
  await run('reset')
  assert.equal(readFileSync(file, 'utf8'), saved)

  const { default: tui } = await import('../chinese-mode/tui.ts')
  const notices = []
  const before = messages.length
  let shortcut
  await tui.setup({
    client: { rpc: () => rpc },
    ui: { toast: { show: item => notices.push(item) } },
    keymap: { layer: factory => { shortcut = factory().commands[0] } },
  })
  assert.equal(shortcut.slash.name, 'zh')
  await shortcut.run()
  assert.match(notices.at(-1).message, /已开启/)
  await shortcut.run('/zh off')
  assert.equal(instructions(), '')
  await shortcut.run('help')
  assert.match(notices.at(-1).message, /\/zh .*查看状态/)
  await shortcut.run('unknown')
  assert.equal(notices.at(-1).variant, 'error')
  assert.equal(messages.length, before)
})
