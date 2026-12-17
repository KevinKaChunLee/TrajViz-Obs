import { describe, expect, test } from 'bun:test'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { PARTIAL_SNAPSHOT, UNKNOWN_SNAPSHOT, ZERO_SNAPSHOT } from '../../hooks/testdata/quality.js'
import { TABS, commandDisplay, commandText, compact, duration, errorMessage, latestPhaseLabel, metrics, percent, resultNavigation, resultPage, safeText, sections, statusText, trend } from '../src/tui-model.js'
import { parseArgs } from '../src/shared/args.js'

describe('result pages', () => {
  test('displayed pages stop at the last complete row when formatting expands a wide table', () => {
    const heading = 'field'.repeat(24)
    const rows = Array.from({ length: 400 }, (_, index) => `| ${index} | ${'v'.repeat(75)} |`)
    const table = [`| step | ${heading} |`, '|---|---|', ...rows, '', 'rows 1–400 of 400'].join('\n')
    const result = { text: table, data: { rows_total: 400, inline: { table }, page: { offset: 0, count: 400, total: 400, unit: 'rows' } } }
    const shown = commandDisplay(result)
    const count = shown.text.match(/^step: /gm)!.length
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThan(400)
    expect(shown.text.length).toBeLessThanOrEqual(64_000)
    expect(shown.text).toEndWith(`rows 1–${count} of 400`)
    expect(resultPage('view steps --limit 400', shown.data)?.next).toBe(`view steps --limit 400 --offset ${count}`)
    expect(result.data.page.count).toBe(400)
  })

  test('back follows visited offsets across pages clipped to different sizes', () => {
    const data = (offset: number, count: number) => ({ rows_total: 100, page: { unit: 'rows', offset, count, total: 100 } })
    const first = 'issues --limit 25 --session "demo run.jsonl"'
    const second = resultNavigation(first, data(0, 8))!.next!
    const third = resultNavigation(second.args, data(8, 12), second.back)!.next!
    const back = resultNavigation(third.args, data(20, 25), third.back)!.previous!
    expect(back.args).toBe(second.args)
    expect(resultNavigation(back.args, data(8, 12), back.back)!.previous!.args).toBe(first)
  })

  test('keeps quoted selectors and filters while stepping by the number of rows actually returned', () => {
    const args = 'view workflow "agent=Foo Bar" --session "demo run.jsonl" --session-id="a b" --limit 5 --offset=0 -offset 8'
    const result = resultPage(args, { rows_total: 18, page: { unit: 'rows', count: 3, offset: 8, total: 18 } })
    expect(result?.label).toBe('Rows 9–11 of 18')
    for (const [command, offset] of [[result?.previous, '3'], [result?.next, '11']] as const) {
      expect(command?.match(/-offset/g)).toHaveLength(1)
      expect(parseArgs(command!)).toEqual({ ...parseArgs(args), flags: { ...parseArgs(args).flags, offset } })
    }
  })

  test('paginates grouped chart lines, preserves old table responses and never pages entire JSON exports', () => {
    expect(resultPage('view token_usage --limit 2', { rows_total: 202, page: { unit: 'lines', count: 2, offset: 0, total: 3 } }))
      .toEqual({ label: 'Lines 1–2 of 3', next: 'view token_usage --limit 2 --offset 2' })
    expect(resultPage('issues --offset=25', { rows_total: 27 }))
      .toEqual({ label: 'Rows 26–27 of 27', previous: 'issues --offset 0' })
    expect(resultPage('issues --json', { rows_total: 27, inline: { data: [] } })).toBeUndefined()
    expect(resultPage('issues', { rows_total: 0 })).toEqual({ label: 'No rows' })
    expect(resultPage('timeline --offset 100', { rows_total: 12 })?.previous).toBe('timeline --offset 0')
    expect(resultPage('timeline', { rows_total: 12, page: { unit: 'rows', offset: 0, total: 12, count: 0 } })?.next).toBeUndefined()
    expect(resultPage('update', { rows_total: 123 })).toBeUndefined()
  })
})

describe('native pane data', () => {
  test('the terminal and desktop overview lead with the retry verdict only for auto-fix forks', () => {
    const summary = 'Auto-fix · improved · Oversized tool output · flagged steps 1 → 0'
    const snap = { ...SNAPSHOT, auto_fix_comparison: { summary } }
    expect(sections(snap, 0, 60)[0]).toEqual({ title: 'Before and after', lines: [summary] })
    expect(sections(snap, 2, 60)).toEqual(sections(SNAPSHOT, 2, 60))
  })

  test('native SDK error objects show only their sanitized message', () => {
    const error = { type: 'rpc.internal', message: '\u001b[31mRPC call failed\u001b[0m\u0007', data: { secret: 'must never be displayed' } }
    expect(errorMessage(error)).toBe('RPC call failed')
    expect(errorMessage(new Error('Native generation failed'))).toBe('Native generation failed')
    expect(errorMessage('Plain failure')).toBe('Plain failure')
    expect(errorMessage(42)).toBe('42')
    expect(errorMessage(null)).toBe('null')
    expect(errorMessage(undefined)).toBe('undefined')
    expect(errorMessage({ message: 7, data: error.data })).toBe('Unknown error.')
    expect(errorMessage({ data: error.data })).toBe('Unknown error.')
  })
  test('text and chart overviews retain the latest labeled phase by step rather than array order', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.phases = [{ name: 'verify\u001b[31m fix\u001b[0m', start: 5, end: 9 }, { name: 'understand', start: 0, end: 4 }]
    expect(latestPhaseLabel(snapshot)).toBe('Latest phase: verify fix')
    expect(sections(snapshot, 0, 60).flatMap(section => section.lines).filter(line => line.startsWith('Latest phase:'))).toEqual(['Latest phase: verify fix'])
    snapshot.phases = []
    expect(latestPhaseLabel(snapshot)).toBeNull()
    expect(sections(snapshot, 0, 60).flatMap(section => section.lines).some(line => line.startsWith('Latest phase:'))).toBe(false)
  })

  test('every tab keeps its diagnostic data and full issue evidence', () => {
    expect(TABS).toEqual(['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline'])
    for (let tab = 0; tab < TABS.length; tab++) {
      const view = sections(SNAPSHOT, tab, 32)
      expect(view.length).toBeGreaterThan(0)
      expect(view.flatMap(section => section.lines).join('\n').length).toBeGreaterThan(0)
    }
    const issues = sections(SNAPSHOT, 2, 32).flatMap(section => section.lines).join('\n')
    for (const issue of SNAPSHOT.issues) {
      expect(issues).toContain(issue.evidence)
      expect(issues).toContain(issue.detail)
      expect(issues).toContain(issue.why)
      expect(issues).toContain(issue.steps.join(', '))
    }
    const tools = sections(SNAPSHOT, 1, 32).flatMap(section => section.lines).join('\n')
    for (const row of SNAPSHOT.tools.by_tool) expect(tools).toContain(row.tool)
    const agents = sections(SNAPSHOT, 4, 32).flatMap(section => section.lines).join('\n')
    for (const row of SNAPSHOT.agents) expect(agents).toContain(row.label)
    expect(sections(SNAPSHOT, 5, 32)[0]?.lines.join('\n')).toContain('71%')
  })

  test('only the text-only terminal needs replacement plots and chart metadata', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.context.window_note = 'Approximate window.'
    const lines = (tab: number, layout: 'text' | 'terminal') =>
      sections(snapshot, tab, 42, layout).flatMap(section => section.lines).join('\n')
    expect(lines(1, 'text')).toContain('━')
    expect(lines(4, 'text')).toContain('/obs view agent_swimlane')
    expect(lines(5, 'text')).toContain('Approximate window.')
    const tools = lines(1, 'terminal'), agents = lines(4, 'terminal'), context = lines(5, 'terminal')
    expect(tools).not.toContain('━')
    expect(tools).toContain('196 calls')
    expect(tools).toContain('reads')
    expect(agents).not.toContain('/obs view agent_swimlane')
    expect(agents).toContain(snapshot.agents[0]!.label)
    expect(context).not.toMatch(/Window source|Approximate window|[▁▂▃▄▅▆▇█]/)
    expect(context).toContain('tokens in context')
    expect(context).toContain('largest drop')
    expect(context).toContain('cache write')
  })

  test('agent spawn origins retain step zero and omit unknown origins', () => {
    const snapshot = structuredClone(SNAPSHOT)
    for (const step of [0, 6]) {
      snapshot.agents[0]!.spawned_by_step = step
      expect(sections(snapshot, 4, 40)[0]?.lines).toContain(`Spawned at step #${step}`)
    }
    snapshot.agents[0]!.spawned_by_step = null
    expect(sections(snapshot, 4, 40)[0]?.lines.some(line => line.startsWith('Spawned at step'))).toBe(false)
    delete snapshot.agents[0]!.spawned_by_step
    expect(sections(snapshot, 4, 40)[0]?.lines.some(line => line.startsWith('Spawned at step'))).toBe(false)
  })

  test('unknown usage stays unknown; native reported cost includes a true zero', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.context.current_pct = null
    snapshot.engine_usage = { context: { window: 200_000 }, cost: { usd: 0 } }
    const values = metrics(snapshot)
    expect(values.find(row => row.label === 'Context')?.value).toBe('—')
    expect(values.find(row => row.label === 'Cost')?.value).toBe('$0.00')
    delete snapshot.engine_usage
    expect(metrics(snapshot).some(row => row.label === 'Cost')).toBe(false)
    expect(statusText(snapshot)).toContain('ctx —')
    expect(statusText({ schema_version: 1, empty: true, reason: 'Not yet', transcript: { path: '' } })).toContain('waiting')
  })

  test('no calls are not a measured failure rate', () => {
    const snap = { ...ZERO_SNAPSHOT, tools: { ...ZERO_SNAPSHOT.tools, calls: 0, success_rate: null, by_tool: [] } }
    expect(metrics(snap).find(metric => metric.label === 'Tools')?.detail).toBe('No calls')
    expect(sections(snap, 1, 40, 'terminal')[0]?.lines).toEqual(['No calls'])
  })

  test('elapsed consistently formats seconds regardless of upstream labels', () => {
    const elapsed = (wall_clock_s: number | null, wall_clock_fmt?: string | null) =>
      metrics({ ...SNAPSHOT, timing: { ...SNAPSHOT.timing, wall_clock_s, wall_clock_fmt } }).find(row => row.label === 'Elapsed')
    expect(elapsed(1_225_440, '14d 4h')).toEqual({ label: 'Elapsed', value: '14d04h', detail: 'p95 31s' })
    expect(elapsed(104.714, '1m 45s')?.value).toBe('1m45s')
    expect(elapsed(104.714)?.value).toBe('1m45s')
    expect(elapsed(null, null)?.value).toBe('—')
    expect(elapsed(0, '0s')?.value).toBe('0.0s')
    expect(elapsed(245, '4m 5s')?.value).toBe('4m05s')
  })

  test('partial evidence keeps unknown tool outcomes separate from zero observed failures in every view', () => {
    const original = JSON.stringify(PARTIAL_SNAPSHOT)
    const values = metrics(PARTIAL_SNAPSHOT)
    expect(values.find(row => row.label === 'Tokens')?.value).toBe('—')
    expect(values.find(row => row.label === 'Tools')?.detail).toContain('0 observed failures · 1 unknown outcome')
    expect(values.find(row => row.label === 'Cache read')?.value).toBe('—')
    expect(statusText(PARTIAL_SNAPSHOT)).toContain('0 observed failures · 1 unknown outcome')
    for (let tab = 0; tab < TABS.length; tab++) {
      const text = sections(PARTIAL_SNAPSHOT, tab, 32).flatMap(section => section.lines).join('\n')
      expect(text).not.toMatch(/\b(?:null|undefined|NaN)\b/)
    }
    const overview = sections(PARTIAL_SNAPSHOT, 0, 80)
    expect(overview.find(section => section.title === 'Health')?.lines.join('\n')).toContain('Tool success unavailable')
    expect(overview.find(section => section.title === 'Data quality')?.lines.join('\n')).toContain('Unknown values use —. /obs view data_quality')
    expect(overview.find(section => section.title.startsWith('Trends'))?.lines[0]).toBe('Tokens/step —▁—')
    expect(sections(PARTIAL_SNAPSHOT, 3, 32).some(section => section.lines.some(line => line.startsWith('Unavailable:')))).toBe(true)
    expect(sections(PARTIAL_SNAPSHOT, 4, 32)[0]?.lines.join('\n')).toContain('0 observed failures · 1 unknown outcome')
    expect(sections(PARTIAL_SNAPSHOT, 6, 32)[0]?.lines.join('\n')).toContain('— tokens')
    expect(JSON.stringify(PARTIAL_SNAPSHOT)).toBe(original)
  })

  test('all-unknown measurements and measured zeros produce different metrics and trend glyphs', () => {
    expect(metrics(UNKNOWN_SNAPSHOT).find(row => row.label === 'Tokens')?.value).toBe('—')
    expect(sections(UNKNOWN_SNAPSHOT, 0, 80).find(section => section.title.startsWith('Trends'))?.lines[0]).toBe('Tokens/step —')
    expect(metrics(ZERO_SNAPSHOT).find(row => row.label === 'Tokens')?.value).toBe('0')
    expect(metrics(ZERO_SNAPSHOT).find(row => row.label === 'Tools')?.detail).toBe('100% success · 0 failed')
    expect(sections(ZERO_SNAPSHOT, 0, 80).find(section => section.title.startsWith('Trends'))?.lines[0]).toBe('Tokens/step ▁')
    const quality = sections(ZERO_SNAPSHOT, 0, 80).find(section => section.title === 'Data quality')?.lines.join('\n')
    expect(quality).toContain('Capture completeness unknown')
    expect(quality).not.toContain('unavailable')
  })

  test('partial evidence qualifies empty issue results and uses singular and plural counts', () => {
    const overview = sections(PARTIAL_SNAPSHOT, 0, 80)
    expect(overview.find(section => section.title === 'Top issues')?.lines).toEqual(['No observed issues.'])
    expect(sections(PARTIAL_SNAPSHOT, 2, 80)[0]?.lines).toEqual(['No observed issues.'])
    expect(overview.find(section => section.title === 'Data quality')?.lines[0]).toBe('Usage incomplete · 1 unknown tool outcome · 1 field unavailable · 1 field unknown · 1 field partial')
    const plural = { ...PARTIAL_SNAPSHOT, tools: { ...PARTIAL_SNAPSHOT.tools, unknown: 2 }, data_quality: { ...PARTIAL_SNAPSHOT.data_quality!, fields: { ...PARTIAL_SNAPSHOT.data_quality!.fields, 'tokens.output': { status: 'unavailable' as const }, duration: { status: 'partial' as const }, text: { status: 'unknown' as const } } } }
    expect(sections(plural, 0, 80).find(section => section.title === 'Data quality')?.lines[0]).toBe('Usage incomplete · 2 unknown tool outcomes · 2 fields unavailable · 2 fields unknown · 2 fields partial')
  })

  test('normal empty sessions explain how to get started while retaining specific error reasons', () => {
    const snapshot = { schema_version: 1 as const, empty: true as const, reason: 'no trajectory steps found (detected format: opencode)', transcript: { path: '' } }
    expect(sections(snapshot, 0, 80)[0]?.lines).toEqual(['Nothing to analyze yet. Start a turn or choose a captured session with /obs sessions.'])
    expect(sections({ ...snapshot, reason: 'Capture was removed.' }, 0, 80)[0]?.lines).toEqual(['Capture was removed.'])
  })

  test('sanitizes previews, labels, notes and empty reasons without mutating source', () => {
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.issues[0]!.evidence = '\u001b[31mtool\u001b[0m\u0000\u001b]8;;https://example.org\u0007link\u001b]8;;\u0007'
    snapshot.trajviz.warnings = ['bad\u001b[2J note\ud800']
    const rendered = sections(snapshot, 2, 40).flatMap(section => section.lines).join('\n')
    expect(rendered).toContain('toollink')
    expect(rendered).not.toMatch(/[\u0000\u001b]/)
    expect(rendered).toContain('note�')
    expect(snapshot.issues[0]!.evidence).toContain('\u001b[31m')
    expect(sections({ schema_version: 1, empty: true, reason: '\u001b[2JEmpty', transcript: { path: '' } }, 0, 10)[0]?.lines).toEqual(['Empty'])
    expect(safeText('日本語\t😀\r\ntext')).toBe('日本語  😀\ntext')
    expect(safeText('x\u001b]title cut')).toBe('x')
  })

  test('names blank comparison headers without changing the saved table', () => {
    const table = '| | reference | candidate |\n|---|---|---|\n| finished | yes | no |'
    const result = { text: table, data: { inline: { table } } }
    expect(commandText(result)).toBe('1.\nMetric: finished\nreference: yes\ncandidate: no')
    expect(result.text).toBe(table)
    expect(result.data.inline.table).toBe(table)
    expect(commandText({ text: '| | |\n|---|---|\n| tokens | unknown |', data: {} })).toBe('1.\nMetric: tokens\nValue: unknown')
  })

  test('renders wide view tables as row cards, preserving escaped pipes and source exports', () => {
    const table = '| step | tool_name | command |\n|---|---|---|\n| 1 | bash | cat a \\| sort |\n| 2 | read | a.py |'
    const result = { text: `Tools · 2 rows\n${table}\nFull view: /tmp/tools.json`, data: { inline: { table } } }
    const rendered = commandText(result)
    expect(rendered).toContain('step: 1\ntool name: bash\ncommand: cat a | sort')
    expect(rendered).toContain('step: 2\ntool name: read\ncommand: a.py')
    expect(rendered).toContain('Full view: /tmp/tools.json')
    expect(result.data.inline.table).toBe(table)
    expect(commandText({ text: '[{"step":1}]', data: result.data })).toBe('[{"step":1}]')
    expect(commandText({ text: table, data: { path: 'scorecard.md' } })).toContain('tool name: bash')
    const fenced = `Example:\n\`\`\`text\n${table}\n\`\`\``
    expect(commandText({ text: fenced, data: {} })).toBe(fenced)
    const nested = `\`\`\`\`markdown\n\`\`\`\n${table}\n\`\`\`\`\n`
    expect(commandText({ text: nested, data: {} })).toBe(nested)
  })
})

describe('bounded terminal figures', () => {
  test('keeps spikes and missing samples within requested columns', () => {
    expect(trend([1, 100, 1, 1, 1, 1], 2)).toHaveLength(2)
    expect(trend([1, 100, 1, 1, 1, 1], 2)).toStartWith('█')
    expect(trend([null, null], 10)).toBe('——')
    expect(trend([], 10)).toBe('No samples')
    expect(trend([0, 0], 0)).toBe('▁')
    expect(trend(Array.from({ length: 400 }, (_, i) => i), 100)).toHaveLength(48)
  })

  test('formats thresholds without impossible clock values', () => {
    expect(percent(0)).toBe('0%')
    expect(percent(0.01)).toBe('<0.1%')
    expect(percent(0.12)).toBe('0.1%')
    expect(compact(999)).toBe('999')
    expect(compact(999.5)).toBe('1k')
    expect(compact(1_200_000)).toBe('1.2M')
    expect(duration(59.5)).toBe('1m00s')
    expect(duration(3599.5)).toBe('1h00m')
    expect(duration(null)).toBe('—')
    expect(percent(Number.NaN)).toBe('—')
  })
})
