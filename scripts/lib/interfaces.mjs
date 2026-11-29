// A plugin's worksWith against what a Canvas MCP release publishes in
// interfaces.json. A version is supported when the release reads it and does
// not write anything older: from oldestRead up to writes. Versions compare
// part by part as numbers, so "3" equals "3.0".

// One verdict per worksWith key, sorted by key: { key, version, supported, text }.
// supported is true or false; text says why, for issues and pull requests.
// interfaces is the release's, or null when it publishes none, which leaves
// every key unchecked: an empty list.
export function compareInterfaces(worksWith, interfaces, canvasVersion) {
  if (interfaces === null) return []
  return Object.entries(worksWith)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, version]) => {
      const published = interfaces[key]
      const verdict = (supported, text) => ({ key, version, supported, text })
      if (published === undefined) return verdict(false, `${key} ${version}: Canvas MCP ${canvasVersion} publishes no ${key} interface`)
      const { writes, oldestRead } = published
      if (compareParts(version, oldestRead) < 0) {
        return verdict(false, `${key} ${version}: older than ${oldestRead}, the oldest that Canvas MCP ${canvasVersion} reads`)
      }
      if (compareParts(version, writes) > 0) {
        return verdict(false, `${key} ${version}: newer than ${writes}, the version that Canvas MCP ${canvasVersion} writes`)
      }
      return verdict(true, `${key} ${version}: supported; Canvas MCP ${canvasVersion} reads ${oldestRead} to ${writes}`)
    })
}

function compareParts(a, b) {
  const [x, y] = [String(a).split('.').map(Number), String(b).split('.').map(Number)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0)
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}
