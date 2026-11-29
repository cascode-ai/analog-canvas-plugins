import assert from "node:assert/strict";
import test from "node:test";
import {
  addedNetlistErrors,
  checkExperimentReferences,
  modelSources,
} from "../dist/packages/virtuoso-import/adapter/hierarchy-guards.js";

test("binding compares complete diagnostics as a multiset and detects authored experiment references", () => {
  const error = {
    code: "NETLIST_E",
    message: "missing input",
    severity: "error",
    objectIds: [],
    parameters: { document: "leaf" },
  };
  const other = { ...error, parameters: { document: "top" } };
  assert.deepEqual(addedNetlistErrors([error], [error, other, error]), [
    other,
    error,
  ]);
  assert.throws(
    () =>
      checkExperimentReferences(
        [
          {
            experiments: [
              { outputs: [{ circuit: { callPath: ["Xdut", "I42"] } }] },
            ],
          },
        ],
        ["I42"],
      ),
    /callPath/,
  );
  assert.throws(
    () =>
      checkExperimentReferences(
        [{ files: [{ text: ".save I(I42.P)" }] }],
        ["I42"],
      ),
    /simulation references/,
  );
  assert.doesNotThrow(() =>
    checkExperimentReferences(
      [{ files: [{ text: ".save I(I420.P)" }] }],
      ["I42"],
    ),
  );
});
test("subcircuit owners and retained implementations cannot silently conflict", () => {
  const src = (id, master, value = "1k") => ({
    id,
    files: [
      {
        path: "models.spi",
        text: ".subckt " + master + " A B\nR0 A B " + value + "\n.ends\n",
      },
    ],
  });
  const a = src("a", "NOR"),
    b = src("b", "nor", "2k");
  assert.deepEqual(modelSources([a], [a], ["leaf"], []), [a]);
  assert.throws(
    () => modelSources([a], [b], ["leaf"], []),
    /Conflicting subcircuit implementations/,
  );
  assert.throws(
    () => modelSources([a], [src("a", "NOR", "2k")], ["leaf"], []),
    /Conflicting model source ID/,
  );
  assert.throws(
    () => modelSources([a], [], ["nor"], []),
    /also declares imported Cell/,
  );
  assert.throws(
    () =>
      modelSources(
        [],
        [],
        ["nor"],
        [{ path: "old.scs", text: "subckt NOR (a b)\nends NOR\n" }],
      ),
    /also declares imported Cell/,
  );
});
