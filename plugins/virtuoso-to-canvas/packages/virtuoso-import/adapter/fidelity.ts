import type { Mapping, Snapshot } from "../core/index.js";

interface ProjectInstance {
  id: string;
  type?: string;
  parameters?: Record<string, unknown>;
  netlist?: { parameters?: Record<string, unknown> };
}
interface Project {
  documents: Array<{ instances: ProjectInstance[] }>;
  defaults?: {
    instancesByType?: Record<string, { parameters?: Record<string, unknown> }>;
  };
}
interface Evidence {
  placements: Array<{ sourceId: string; targetId: string }>;
  unconvertedShapes: string[];
  parameterSources: Record<string, Record<string, string>>;
}
interface Diagnostic {
  code: string;
  message: string;
  objectIds?: string[];
  parameters?: { instanceId?: string };
}
interface Entry {
  code: string;
  reason: string;
  impact: "capture" | "drawing" | "connectivity" | "electrical";
  instanceId?: string;
  objectId?: string;
  sourceField?: string;
  sourceValue?: unknown;
  targetField?: string;
  targetValue?: unknown;
}
export function assessFidelity(
  source: Snapshot,
  mappings: Map<string, Mapping>,
  project: Project,
  raw: Evidence,
  genericBoxes: string[],
  diagnostics: Diagnostic[],
  checks: Record<string, string>,
) {
  const entries: Entry[] = [];
  const targetIds = new Map(
    raw.placements.map((p) => [p.sourceId, p.targetId]),
  );
  const sourceIds = new Map(
    raw.placements.map((p) => [p.targetId, p.sourceId]),
  );
  const targets = new Map(
    project.documents[0]!.instances.map((i) => [i.id, i]),
  );
  for (const reason of source.warnings)
    entries.push({ code: "EXPORT_WARNING", reason, impact: "capture" });
  for (const inst of source.instances) {
    const mapping = mappings.get(inst.id);
    const target = targets.get(targetIds.get(inst.id) ?? "");
    if (!target || !mapping) {
      entries.push({
        code: "INSTANCE_OMITTED",
        instanceId: inst.id,
        sourceValue: inst.name,
        targetValue: null,
        reason: "Instance excluded by conversion settings",
        impact: "connectivity",
      });
      continue;
    }
    const parameters = {
      ...project.defaults?.instancesByType?.[target.type ?? ""]?.parameters,
      ...target.netlist?.parameters,
      ...target.parameters,
    };
    const selected = new Map<string, unknown>();
    for (const param of [...inst.effectiveCdfParameters, ...inst.properties]) {
      if (
        !selected.has(param.name) ||
        (param.value !== null && param.value !== "")
      )
        selected.set(param.name, param.value);
    }
    for (const [name, sourceValue] of selected) {
      const targetField = mapping.parameters[name];
      const present =
        targetField !== undefined && Object.hasOwn(parameters, targetField);
      const written =
        present &&
        Object.hasOwn(raw.parameterSources[inst.id] ?? {}, targetField);
      entries.push({
        instanceId: inst.id,
        sourceField: name,
        sourceValue,
        targetField,
        targetValue: present ? parameters[targetField!] : null,
        impact: "electrical",
        code: written
          ? "PARAMETER_WRITTEN"
          : present
            ? "TARGET_DEFAULT"
            : targetField
              ? "PARAMETER_ABSENT"
              : "PARAMETER_UNMAPPED",
        reason: written
          ? "Target project value; source and target electrical semantics require library evidence"
          : present
            ? "The target supplies this value; the converter wrote no source parameter"
            : targetField
              ? "Mapped parameter is absent from the delivered instance"
              : "No parameter rule; effect on device behavior is unverified",
      });
    }
    if (genericBoxes.includes(inst.id))
      entries.push({
        code: "GENERIC_BOX",
        instanceId: inst.id,
        sourceValue: inst.symbolId,
        targetValue: target.type ?? mapping.symbol,
        impact: "drawing",
        reason:
          "External pins represented by a generic block; source artwork and internal behavior are absent",
      });
    for (const term of inst.terminals)
      if (!Object.hasOwn(mapping.pins, term.name)) {
        entries.push({
          code: "PIN_OMITTED",
          instanceId: inst.id,
          sourceField: term.name,
          sourceValue: term.netId,
          targetValue: null,
          impact: "connectivity",
          reason: "Pin excluded by the mapping rule",
        });
      }
  }
  const shapes = new Map(source.shapes.map((s) => [s.id, s]));
  for (const id of raw.unconvertedShapes)
    entries.push({
      code: "SHAPE_OMITTED",
      objectId: id,
      sourceValue: shapes.get(id)?.type,
      targetValue: null,
      impact: "drawing",
      reason: "No supported target drawing primitive",
    });
  for (const d of diagnostics) {
    const ids = [
      ...new Set(
        [...(d.objectIds ?? []), d.parameters?.instanceId].filter(
          (id): id is string => !!id && sourceIds.has(id),
        ),
      ),
    ];
    for (const id of ids.length ? ids : [undefined])
      entries.push({
        code: d.code,
        instanceId: id ? sourceIds.get(id) : undefined,
        reason: d.message,
        targetValue: null,
        impact: "electrical",
      });
  }
  return { version: 1, checks, entries };
}
