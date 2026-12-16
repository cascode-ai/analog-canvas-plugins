# Drawing controls in 0.2.2

These four interoperability examples use the synthetic terminal lists and parameter names in the plugin tests. Reconstruct them from the following inputs and the corresponding Canvas pin names. No user snapshots, foundry files, process models or site rules are required.

- In tests/fixture.mjs the resistor master analogLib/res has PLUS and MINUS. Connect them in order to resistor pins 1 and 2. The table reads r into value. The separate recommendation command suggests only that symbol and its pins for the symbol view. Review parameter intent before confirming.
- The same synthetic circuit in tests/common-source.mjs has one input and one output terminal. Connect basic/ipin and basic/opin by their respective single terminal names to the only Canvas port pin P.
- In tests/common-source.mjs the teaching example gpdk045/nmos1v uses four same-named transistor pins D, G, S and B and passes w and l through. This is a drawing control without a model assignment.

The plugin code and these example bindings use the plugin MIT terms. No example establishes compatibility with a PDK. The prior broad default table and rotated recommendations are withdrawn. Review each design before upgrading. Put site rules you are authorized to use in your personal mappings outside the installation. Check extra pins, omissions, parameters, model identity and unresolved devices. The automatic box preserves connectivity without supplying electrical behavior. Do not rely on it for simulation.
