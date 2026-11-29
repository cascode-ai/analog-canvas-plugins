import { createHash } from "node:crypto";
import {
  BackendError,
  digest,
  stable,
  z,
  type Snapshot,
} from "../core/index.js";

export interface SourceBindingRow {
  instanceId: string;
  sourceInstanceId: string;
  memberName: string;
  pinMap: Record<string, string>;
}
export interface EvidenceInstance extends SourceBindingRow {
  canvasIdentity: { symbolId: string; target: unknown; externalName?: string };
}
export const evidencePath = (documentId: string) =>
  `virtuoso-source/${digest(documentId)}.json`;
const fileSchema = z.looseObject({
  id: z.string(),
  path: z.string(),
  hash: z.string(),
  content: z.object({ text: z.string(), encoding: z.literal("utf-8") }),
});
type SourceFile = z.infer<typeof fileSchema>;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
function invalid(message: string): never {
  throw new BackendError("INVALID_SOURCE_EVIDENCE", message);
}
const manifest = z.looseObject({ files: z.array(z.unknown()) });
const occurrence = z.looseObject({
  id: z.string(),
  type: z.string().optional(),
  symbolId: z.string().optional(),
  target: z.unknown().optional(),
  netlist: z.looseObject({ binding: z.unknown().optional() }).optional(),
});
export function evidenceIdentity(
  input: unknown,
  defaults: Record<string, { target?: unknown }>,
  externalDefinitions?: unknown,
) {
  const i = occurrence.parse(input);
  const symbolId =
    i.type ?? i.symbolId ?? invalid("Instance has no symbol: " + i.id);
  const target =
    i.target ?? i.netlist?.binding ?? defaults[symbolId]?.target ?? null;
  const external = z
    .object({
      kind: z.literal("external-subcircuit"),
      definitionId: z.string(),
    })
    .safeParse(target);
  if (external.success && Array.isArray(externalDefinitions)) {
    const definition = externalDefinitions.find(
      (d) => d.id === external.data.definitionId,
    );
    if (!definition)
      invalid("Unknown external definition: " + external.data.definitionId);
    return {
      symbolId,
      target,
      externalName: z.string().parse(definition.name),
    };
  }
  return { symbolId, target };
}
const typeDefaults = z.looseObject({
  instancesByType: z
    .record(z.string(), z.looseObject({ target: z.unknown().optional() }))
    .optional(),
});
function evidenceFile(
  documentId: string,
  snapshot: Snapshot,
  instances: EvidenceInstance[],
): SourceFile {
  const text = JSON.stringify({
    format: "virtuoso-cell-source-v1",
    documentId,
    snapshot,
    instances,
  });
  if (text.length > 16 * 1024 * 1024)
    invalid("Cell source exceeds the Canvas source-file limit: " + documentId);
  return {
    id: "virtuoso-source-" + digest(documentId),
    path: evidencePath(documentId),
    hash: sha(text),
    content: { encoding: "utf-8", text },
  };
}
// Generated marker artwork has no OA occurrence. Only observed source instances get rows.
export function recordCellSource(
  project: { [k: string]: unknown },
  documentId: string,
  snapshot: Snapshot,
  rows: SourceBindingRow[],
  occurrences: unknown[],
) {
  const defaults =
    typeDefaults.parse(project.defaults ?? {}).instancesByType ?? {};
  const current = new Map(
    occurrences.map((i) => [
      occurrence.parse(i).id,
      evidenceIdentity(i, defaults, project.externalSubcircuitDefinitions),
    ]),
  );
  const sources = new Set(snapshot.instances.map((i) => i.id));
  const seen = new Set<string>();
  const instances = rows.map((row) => {
    const canvasIdentity = current.get(row.instanceId);
    if (
      !canvasIdentity ||
      !sources.has(row.sourceInstanceId) ||
      seen.has(row.instanceId)
    )
      invalid(
        "Missing or duplicate occurrence for source binding: " + row.instanceId,
      );
    seen.add(row.instanceId);
    return { ...row, canvasIdentity };
  });
  const source = manifest.parse(project.source);
  const file = evidenceFile(documentId, snapshot, instances);
  const files = source.files.filter((f) => !isEvidenceFor(f, documentId));
  project.source = { ...source, files: [...files, file] };
}
function isEvidenceFor(input: unknown, docId: string) {
  const f = fileSchema.safeParse(input);
  if (!f.success || f.data.path !== evidencePath(docId)) return false;
  const v = JSON.parse(f.data.content.text);
  if (
    v.format !== "virtuoso-cell-source-v1" ||
    v.documentId !== docId ||
    sha(f.data.content.text) !== f.data.hash
  )
    invalid("Invalid original cell source: " + docId);
  return true;
}
export function mergeCellSources(
  parent: unknown,
  child: unknown,
  childIds: string[],
) {
  const source = manifest.parse(parent);
  const imported = manifest.extend({ entry: z.null() }).parse(child);
  const files = [...source.files];
  for (const input of imported.files) {
    if (!childIds.some((id) => isEvidenceFor(input, id)))
      invalid("Child contains a source file that needs explicit import");
    const f = fileSchema.parse(input);
    if (
      files.some((x) => {
        const row = z
          .looseObject({ id: z.string(), path: z.string() })
          .parse(x);
        return row.id === f.id || row.path === f.path;
      })
    )
      invalid("Conflicting source file: " + f.path);
    files.push(f);
  }
  return { ...source, files };
}
// An explicit Cell promotion changes the electrical binding while retaining the original OA master.
export function rebindSourceIdentity(
  source: unknown,
  docId: string,
  changes: Map<string, { before: unknown; after: unknown }>,
  externalDefinitions: unknown,
) {
  const m = manifest.parse(source);
  const files = m.files.map((input) => {
    if (!isEvidenceFor(input, docId)) return input;
    const f = fileSchema.parse(input),
      cell = JSON.parse(f.content.text);
    for (const row of cell.instances as EvidenceInstance[]) {
      const change = changes.get(row.instanceId);
      if (!change) continue;
      if (
        stable(row.canvasIdentity) !==
        stable(evidenceIdentity(change.before, {}, externalDefinitions))
      )
        invalid("Caller source identity changed: " + row.instanceId);
      row.canvasIdentity = evidenceIdentity(
        change.after,
        {},
        externalDefinitions,
      );
    }
    return evidenceFile(docId, cell.snapshot, cell.instances);
  });
  return { ...m, files };
}
