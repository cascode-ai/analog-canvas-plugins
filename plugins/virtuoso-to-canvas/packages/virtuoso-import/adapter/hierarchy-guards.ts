import { BackendError, stable, z } from "../core/index.js";
const file = z.looseObject({ path: z.string(), text: z.string() });
export const ModelSource = z.looseObject({
  id: z.string(),
  files: z.array(file),
});
type Source = z.infer<typeof ModelSource>;
function conflict(message: string): never {
  throw new BackendError("INVALID_HIERARCHY_BINDING", message);
}

/** Keep committed model implementations, dependency metadata and drafts intact. */
export function modelSources(
  parent: Source[],
  child: Source[],
  importedNames: string[],
  parentSourceFiles: unknown,
) {
  const imported = new Set(importedNames.map((n) => n.toLowerCase()));
  const sources = new Map(parent.map((s) => [s.id, s]));
  for (const s of child) {
    const old = sources.get(s.id);
    if (old && stable(old) !== stable(s))
      conflict("Conflicting model source ID: " + s.id);
    sources.set(s.id, s);
  }
  const owners = new Map<string, string>();
  function inspect(text: string, owner: string, path: string) {
    for (const m of text.matchAll(
      /^\s*\.?subckt\s+([^\s();]+)(?=\s|\(|$)/gim,
    )) {
      const name = m[1]!.toLowerCase();
      if (imported.has(name))
        conflict(
          "Model source " +
            owner +
            "/" +
            path +
            " also declares imported Cell " +
            m[1] +
            "; resolve its existing implementation",
        );
      const previous = owners.get(name);
      if (previous && previous !== owner)
        conflict(
          "Conflicting subcircuit implementations for " +
            m[1] +
            ": " +
            previous +
            " and " +
            owner,
        );
      owners.set(name, owner);
    }
  }
  for (const s of sources.values())
    for (const f of s.files) inspect(f.text, s.id, f.path);
  if (Array.isArray(parentSourceFiles))
    for (const f of parentSourceFiles)
      if (typeof f?.text === "string")
        inspect(f.text, "parent project source", f.path ?? "");
  return [...sources.values()];
}

/** References in simulator text and call paths are authored names, not stable part IDs. */
export function checkExperimentReferences(
  folders: unknown,
  oldNames: string[],
) {
  if (!folders || !oldNames.length) return;
  const names = new Set(oldNames.map((n) => n.toLowerCase()));
  function walk(value: unknown, at: string[], authored = false): void {
    if (typeof value === "string" && authored) {
      // References may occur in a .save expression, an ngspice vector or a Spectre path.
      for (const n of names) {
        const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (
          new RegExp(
            "(?<![A-Za-z0-9_])" + escaped + "(?![A-Za-z0-9_])",
            "i",
          ).test(value)
        )
          conflict(
            "Existing simulation references " +
              n +
              " at " +
              at.join("/") +
              "; migrate the experiment or its source before rebinding",
          );
      }
    } else if (Array.isArray(value))
      value.forEach((item, i) => walk(item, [...at, String(i)], authored));
    else if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) {
        const named =
          authored ||
          [
            "callPath",
            "text",
            "vector",
            "expression",
            "command",
            "commands",
            "rawText",
          ].includes(k);
        walk(v, [...at, k], named);
      }
  }
  walk(folders, ["simulationFolders"]);
}

type Diagnostic = {
  code: string;
  severity: string;
  objectIds?: string[];
  [key: string]: unknown;
};
export function addedNetlistErrors(
  previous: Diagnostic[],
  current: Diagnostic[],
) {
  const key = (d: Diagnostic) =>
    stable({
      ...d,
      ...(d.objectIds ? { objectIds: [...d.objectIds].sort() } : {}),
    });
  const known = new Map<string, number>();
  for (const d of previous)
    if (d.severity === "error") {
      const k = key(d);
      known.set(k, (known.get(k) ?? 0) + 1);
    }
  return current.filter((d) => {
    if (d.severity !== "error") return false;
    const k = key(d),
      seen = known.get(k) ?? 0;
    if (!seen) return true;
    known.set(k, seen - 1);
    return false;
  });
}
