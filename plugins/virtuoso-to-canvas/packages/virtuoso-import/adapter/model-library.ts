import { BackendError, digest, stable, z } from "../core/index.js";

const name = z.string().min(1);
const librarySchema = z.strictObject({
  language: z.enum(["spice", "spectre"]),
  entry: name,
  files: z
    .array(z.strictObject({ path: name, text: z.string().min(1) }))
    .min(1),
  subcircuits: z.array(name).min(1),
});
const definition = z.looseObject({
  id: name,
  name,
  implementation: z.unknown().optional(),
});
export function externalModelBindings(project:Record<string,unknown>){
  return z.array(definition).parse(project.externalSubcircuitDefinitions??[]).map(d=>({
    definitionId:d.id,name:d.name,
    implementation:d.implementation??null
  }));
}
export const libraryFormat=(input:unknown)=>librarySchema.parse(input).language;
export function checkModelExport(value:unknown) {
  const netlist=z.looseObject({status:name,diagnostics:z.array(z.looseObject({severity:name,code:name,message:name}))}).parse(value);
  const errors=netlist.diagnostics.filter(d=>d.severity==="error" && (d.code==="MODEL_INTERFACE_MISMATCH" || d.code.startsWith("MODEL_SOURCE_")));
  if(errors.length) invalid(errors.map(e=>e.message).join("\n"));
  return {status:netlist.status,diagnostics:netlist.diagnostics};
}
function invalid(message: string): never {
  throw new BackendError("INVALID_MODEL_LIBRARY", message);
}

/** Bind only explicitly supplied implementations. Canvas validates their formal interfaces on load. */
export function bindModelLibrary(
  project: Record<string, unknown>,
  input: unknown,
) {
  const parsed = librarySchema.safeParse(input);
  if (!parsed.success)
    invalid("Invalid model library: " + parsed.error.message);
  const { files, language, entry, subcircuits } = parsed.data;
  const paths = new Set(files.map((f) => f.path));
  if (paths.size !== files.length || !paths.has(entry))
    invalid("Model library needs one unique entry file and unique paths");
  if (new Set(subcircuits).size !== subcircuits.length)
    invalid("Duplicate subcircuit in model library");
  const definitions = z
    .array(definition)
    .parse(project.externalSubcircuitDefinitions ?? []);
  const source = {
    id: "model-source-" + digest({ language, entry, files }),
    language,
    entry,
    files,
    revision: 1,
    dependencies: [],
  };
  for (const subcircuit of subcircuits) {
    const matches = definitions.filter((d) => d.name === subcircuit);
    if (matches.length !== 1)
      invalid("Expected one external definition for " + subcircuit);
    const d = matches[0]!;
    if (d.implementation)
      invalid(
        "External definition already has an implementation: " + subcircuit,
      );
    d.implementation = {
      kind: "source",
      sourceId: source.id,
      entry: subcircuit,
    };
  }
  project.externalSubcircuitDefinitions = definitions;
  project.modelSources = [
    ...z.array(z.unknown()).parse(project.modelSources ?? []),
    source,
  ];
  return source.id;
}

export function verifyModelLibrary(
  project: Record<string, unknown>,
  input: unknown,
) {
  const { language, entry, files, subcircuits } = librarySchema.parse(input);
  const id = "model-source-" + digest({ language, entry, files });
  const saved = z
    .array(
      z.looseObject({
        id: name,
        files: z.array(z.unknown()),
        language: name,
        entry: name,
      }),
    )
    .parse(project.modelSources)
    .find((s) => s.id === id);
  if (
    !saved ||
    saved.language !== language ||
    saved.entry !== entry ||
    stable(saved.files) !== stable(files)
  )
    invalid("Canvas did not retain the supplied model library");
  const defs = z.array(definition).parse(project.externalSubcircuitDefinitions);
  for (const subcircuit of subcircuits) {
    const binding = defs.find((d) => d.name === subcircuit)?.implementation;
    if (
      stable(binding) !==
      stable({ kind: "source", sourceId: id, entry: subcircuit })
    )
      invalid("Canvas did not retain the implementation of " + subcircuit);
  }
}
