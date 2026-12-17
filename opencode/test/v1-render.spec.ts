import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Load OpenTUI's JSX compiler in a fresh process, as the terminal does.
function render(code: string, plain = true) {
  const harness = `
    import { testRender } from '@opentui/solid'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    import { Backend } from './src/backend.ts'
    import { LocalCheckoutUpdater } from './src/shared/local-update.ts'
    import plugin from './src/v1/tui.tsx'

    const noop = () => {}, life = new AbortController(), events = {}, notices = []
    const route = { name:'session', params: { sessionID:'ses_main' } }
    let dispose, submit, slots, dialog, dismiss, view, keys
    const clear = () => { const close = dismiss; dialog = dismiss = undefined; close?.() }
    const run = async args => {
      if (!submit({ focused: { plainText:'/obs ' + args, traits:{owner:'opencode', role:'prompt'} } })) throw new Error('Command not handled')
      await Bun.sleep(10)
    }
    const mount = async (render, width=84, height=26) => {
      await view?.dispose()
      view = await testRender(render, { width, height, consoleMode:'disabled' })
    }
    const frame = async () => {
      await view.renderOnce(); await view.flush()
      return view.captureCharFrame()
    }
    const colors = () => new Set(view.captureSpans().lines.flatMap(line =>
      line.spans.filter(span => span.text.trim()).map(span => span.fg.toInts().join(',')))).size
    await plugin.tui({
      app:{version:'1.19.6'}, state:{path:{directory:process.cwd()}}, route:{current:route},
      lifecycle:{signal:life.signal,onDispose:fn=>dispose=fn}, kv:{get:(_,v)=>v,set:noop},
      theme:{current:{text:'white',textMuted:'gray',primary:'blue',accent:'magenta',warning:'yellow',success:'green',error:'red'}},
      keymap:{dispatchCommand:noop,registerLayer:layer=>{
        if (layer.mode === 'base') submit=layer.bindings[0].cmd
        if (layer.mode !== 'modal') return noop
        keys = Object.fromEntries(layer.bindings.map(binding=>[binding.key,binding.cmd]))
        return () => { keys=undefined }
      }},
      tuiConfig:{keybinds:{get:()=>[{}]}},
      event:{on:(name,fn)=>{ events[name]=fn; return noop }},slots:{register:value=>slots=value.slots},
      ui:{toast:({message})=>notices.push(message),dialog:{get open(){return !!dialog},setSize:noop,clear,
        replace:(render,close)=>{ clear(); dialog=render; dismiss=close }}},
    }, {statusline:true})
    try { ${code} } finally { clear(); life.abort(); await dispose(); await view?.dispose() }
  `
  return JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', harness], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 12_000,
    env: { ...process.env, TERM:'xterm-256color', NO_COLOR:plain ? '1' : undefined,
      TRAJVIZ_OBS_TELEMETRY:'0', TRAJVIZ_OBS_UPDATE_NOTICES:'0', TRAJVIZ_OBS_TELEMETRY_STATE_DIR:'disabled' },
  }))
}

test('1.x uses the available dialog width and marks active tabs without colors', () => {
  const { summary, wide, narrow, colorCount } = render(`
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview')
    await mount(dialog, 112, 40)
    const summary = await frame()
    const colorCount = colors()
    view.mockInput.pressKey('2')
    const wide = await frame()
    view.resize(40, 28)
    const narrow = await frame()
    console.log(JSON.stringify({summary, wide, narrow, colorCount}))
  `)
  expect(colorCount).toBe(1)
  expect(summary).toContain('▸1 Overview')
  expect(summary).toContain('context 71% · Warning')
  expect(wide).toContain('▸2 Tools')
  expect(wide).toContain('━'.repeat(20))
  expect(narrow).toContain('▸2')
  expect(narrow).toContain('━'.repeat(8))
  expect(narrow).not.toContain('━'.repeat(14))
})

test('1.x refresh preserves the active tab, expanded view and watch preference', () => {
  const { updated, calls, closed } = render(`
    let calls = 0
    Backend.prototype.snapshot = async () => { calls++; return SNAPSHOT }
    await run('overview')
    await mount(dialog,112,40)
    await frame()
    for (const key of ['2','f','w','r']) view.mockInput.pressKey(key)
    await Bun.sleep(30)
    await mount(dialog,112,40)
    const updated = await frame()
    view.mockInput.pressKey('x')
    await frame()
    console.log(JSON.stringify({updated,calls,closed:!dialog}))
  `)
  expect(updated).toContain('▸2 Tools')
  expect(updated).toContain('Watch: Off')
  expect(updated).toContain('f Restore')
  expect(calls).toBe(2)
  expect(closed).toBe(true)
})

test('1.x uses host theme colors and keeps unavailable health distinct from successful results', () => {
  const { summary, colorCount } = render(`
    Backend.prototype.snapshot = async () => ({
      ...SNAPSHOT, tools:{...SNAPSHOT.tools,calls:0,failed:0},
      health:[{metric:'tool_success',status:'good',label:'N/A'},...SNAPSHOT.health.slice(1)],
    })
    await run('overview')
    await mount(dialog, 112, 40)
    console.log(JSON.stringify({summary:await frame(),colorCount:colors()}))
  `, false)
  expect(colorCount).toBeGreaterThan(3)
  expect(summary).toContain('Tool success Unavailable')
  expect(summary).not.toContain('N/A · Good')
})

test('1.x pins a selected session without opening a dialog or replacing the active status line', () => {
  const result = render(`
    const revisions = { ses_main:10, ses_other:20 }
    Backend.prototype.resolve = async (id, selector) => ({ sessionID: selector ? 'ses_other' : id })
    Backend.prototype.snapshot = async function(id, signal, selector) {
      const target = (await this.resolve(id,selector)).sessionID
      return {...SNAPSHOT, counts:{...SNAPSHOT.counts,assistant_steps:++revisions[target]}}
    }
    const props = {session_id:'ses_main'}
    await mount(() => [slots.sidebar_content(null, props), slots.session_prompt_right(null, props)])
    await run('pane --session ses_o')
    const first = await frame()
    for (const sessionID of ['ses_main','ses_other']) events['session.idle']({properties:{sessionID}})
    await Bun.sleep(650)
    const changed = await frame()
    await run('pane close')
    const closed = await frame()
    console.log(JSON.stringify({first,changed,closed,modal:!!dialog}))
  `)
  expect(result.modal).toBe(false)
  expect(result.first).toContain('ses_other')
  expect(result.first).toContain('Steps 21')
  expect(result.changed).toContain('Steps 22')
  expect(result.changed).toContain('obs: 11 steps')
  expect(result.closed).not.toContain('TrajViz Obs')
  expect(result.closed).toContain('obs: 11 steps')
})

test('1.x keeps progress on screen through a long command and clears it on cancellation', () => {
  const { during, after, notices } = render(`
    Backend.prototype.snapshot = async (_, signal) => new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)))
    await mount(slots.app_bottom)
    await run('overview')
    await Bun.sleep(3800)
    const during = await frame()
    await run('cancel')
    const after = await frame()
    console.log(JSON.stringify({during,after,notices}))
  `)
  expect(during).toMatch(/Obs · overview · \d+s · \/obs cancel/)
  expect(after).not.toContain('/obs cancel')
  expect(notices).toContain('Cancelled.')
}, 15_000)

test('1.x long confirmation plans scroll independently of the choices, dismissal never applies a plan', () => {
  const { first, end, declined, approved } = render(`
    let applied = 0
    LocalCheckoutUpdater.prototype.check = async () => ({plan:{
      root:'/long/path/'.repeat(80),effectiveRemote:'remote',currentVersion:'1',availableVersion:'2',available:'abc',token:'test'
    }})
    LocalCheckoutUpdater.prototype.apply = async () => { applied++; return {text:'Updated'} }
    await run('update')
    await mount(dialog, 38, 18)
    const first = await frame()
    for (let i=0; i<20; i++) keys.pagedown()
    const end = await frame()
    clear()
    await Bun.sleep(10)
    await view.dispose(); view=undefined
    if (keys) throw new Error('Dialog scroll keys left registered')
    const declined = applied
    await run('update')
    await mount(dialog, 38, 18)
    await frame()
    view.mockInput.pressEnter()
    await Bun.sleep(10)
    console.log(JSON.stringify({first,end,declined,approved:applied}))
  `)
  expect(first).toContain('long/path')
  expect(first).not.toContain('after updating')
  expect(end).toContain('after updating')
  for (const screen of [first,end]) {
    expect(screen).toContain('[Enter/y Confirm]')
    expect(screen).toContain('[Esc/n Cancel]')
  }
  expect(declined).toBe(0)
  expect(approved).toBe(1)
})
