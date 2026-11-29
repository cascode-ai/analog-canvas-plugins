// Health issues: the one open issue per failing plugin that the weekly report
// keeps. Its body starts with a marker naming the plugin. One open for more
// than 60 days makes the plugin needs-maintainer: the index says so, and its
// failing build no longer blocks a Canvas upgrade.

export const UNRESOLVED_DAYS = 60
const DAY_MS = 24 * 60 * 60 * 1000
const MARKER = /^<!-- plugin-health: ([a-z0-9]+(?:-[a-z0-9]+)*) -->/

export const healthMarker = id => `<!-- plugin-health: ${id} -->`

// The open health issue of each plugin: Map id → { number, title, body, createdAt }.
// Should two carry the same marker, the older one counts.
export function healthIssues(issues) {
  const byPlugin = new Map()
  for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
    const id = MARKER.exec(issue.body ?? '')?.[1]
    if (id !== undefined && !byPlugin.has(id)) byPlugin.set(id, issue)
  }
  return byPlugin
}

// The day a health issue opened at createdAt makes its plugin needs-maintainer.
export const needsMaintainerFrom = createdAt => new Date(Date.parse(createdAt) + UNRESOLVED_DAYS * DAY_MS)

// Map id → issue, for the plugins whose health issue has been open for more than 60 days.
export function needsMaintainer(byPlugin, now = new Date()) {
  return new Map([...byPlugin].filter(([, issue]) => needsMaintainerFrom(issue.createdAt) < now))
}

// The index status of each plugin that is not active: Map id → 'needs-maintainer'.
export const statusesOf = marked => new Map([...marked.keys()].map(id => [id, 'needs-maintainer']))
