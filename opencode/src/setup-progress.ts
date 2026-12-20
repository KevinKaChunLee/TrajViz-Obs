/** Accept fixed bootstrap signals only. Package manager output can contain private URLs and paths. */
export function setupPhase(line: string): string | undefined {
  switch (line.trim()) {
    case 'obs-phase: wait': return 'Waiting for another session to finish setup…'
    case 'obs-phase: create': return 'One-time setup (1/3) · Creating Python environment…'
    case 'obs-phase: install': return 'One-time setup (2/3) · Installing agent-trajviz…'
    case 'obs-phase: verify': return 'One-time setup (3/3) · Verifying the runtime…'
  }
}
