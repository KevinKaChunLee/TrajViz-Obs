import { errorMessage } from './tui-model.js'

/** Both terminals receive an explicit URL from the local dashboard launcher. */
export async function openDashboard(value: string, notice: (text: string, error?: boolean) => void): Promise<void> {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only HTTP dashboard URLs can be opened.')
    const command = process.platform === 'darwin' ? ['open', url.href] : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url.href] : ['xdg-open', url.href]
    const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    if (await child.exited) notice(`Open this URL in your browser: ${url.href}`)
  } catch (error) { notice(`Browser unavailable: ${errorMessage(error)}. URL: ${value}`, true) }
}
