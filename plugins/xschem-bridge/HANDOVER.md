# Offline handover rehearsal

Reproduce the scalar R/C path on the 10 kΩ, 10 nF low-pass reference with xschem bridge from this checkout. Change only the released MCP pair, keeping Node, xschem, ngspice, the drawings, stimulus and Spec fixed. No credentials or production changes are involved. Use a clean Linux account and a reviewed copy of the plugin. Do not run these scripts on substituted designs.

## Provision once

Tested on Ubuntu 24.04 x86-64 with Node 24.21.0, Python 3.12.3, GNU tar, gawk, Tcl/Tk 8.6, xschem 3.4.4-1 and ngspice 42+ds-3build1. Put the runtime tools on PATH. Use a directory outside the plugin. The following commands use Bash.

```sh
set -eu
export KIT=$(mktemp -d)
export OLD="$KIT/0.17.164" NEW="$KIT/0.17.167"
for v in 0.17.164 0.17.167; do
  mkdir "$KIT/$v"
  for f in SHA256SUMS.txt interfaces.json analog-canvas-mcp-server-$v.tgz analog-canvas-headless-$v.mjs; do
    curl -fsSL "https://github.com/cascode-ai/analog-canvas/releases/download/mcp-v$v/$f" -o "$KIT/$v/$f"
  done
done
(cd "$OLD" && echo "70169dab0ee9b35ab3a7a6e1da7eeec3ac27d8c54151400ec35e307a6070010f  SHA256SUMS.txt" | sha256sum -c -)
(cd "$NEW" && echo "032424474cdde4186335e67c63082c3893a11de11b34b2bb4536eaf1802045af  SHA256SUMS.txt" | sha256sum -c -)
for d in "$OLD" "$NEW"; do (cd "$d" && sha256sum --ignore-missing -c SHA256SUMS.txt); done
```

To use the Ubuntu package without installing globally, run the next commands with the runtime libraries already present. The rc file limits library lookup to the trusted working directory and the package library. If you use an installed xschem, set `SHARE=/usr/share/xschem` and skip extraction.

```sh
(cd "$KIT" && apt download xschem=3.4.4-1 &&
  echo "6576e0660582dd4729e5f7dc28603952d5b4488a8028408a71663ea0bf1648f1  xschem_3.4.4-1_amd64.deb" | sha256sum -c - &&
  dpkg-deb -x xschem_3.4.4-1_amd64.deb native)
export PATH="$KIT/native/usr/bin:$PATH"
export SHARE="$KIT/native/usr/share/xschem"
export XSCHEM_RC="$KIT/xrc"
cat > "$XSCHEM_RC" <<'EOF'
set XSCHEM_SHAREDIR $env(SHARE)
source $XSCHEM_SHAREDIR/xschemrc
set XSCHEM_LIBRARY_PATH [pwd]:$XSCHEM_SHAREDIR/xschem_library/devices:$XSCHEM_SHAREDIR/xschem_library
EOF
```

## Replay disconnected

Start in the extracted plugin. Disconnect first, use an empty HOME and keep `OLD`, `NEW`, `SHARE`, `PATH` and `XSCHEM_RC` from provisioning. Each command needs a fresh destination. Initializing the simulation directory avoids a startup crash observed with the extracted Ubuntu build. GNU tar's `-m` avoids restoring package timestamps on mounted filesystems.

```sh
unset DISPLAY
export HOME="$KIT/empty-home"
mkdir -p "$HOME/.xschem/simulations"
xschem --rcfile "$XSCHEM_RC" -x -v
ngspice -v
/usr/bin/time -v python3 -B tests/handover.py "$OLD" "$NEW" "$KIT/trial"
cat "$KIT/trial/handover.json"
du -sb "$OLD" "$NEW" "$KIT/trial"
```

The script verifies both release sets, recreates fresh MCP installations and invokes the actual CLI. Every leg uses xschem on the supplied and regenerated schematics, compares SPICE, reopens the Project, and measures the native, imported, returned and reopened circuits in ngspice. The separate analytic check is `-10 log10(1 + (2πfRC)²)` at 1 kHz within 0.001 dB. Check the unchanged Spec of −2 to −1 dB. Inspect the three `lowpass/source/report.json` files for diagnostics and geometry. Each should have six segments, five routes and no pin adjustments.

| Leg | MCP | Project write | EDA Source write | Requested EDA Source | Expected 1 kHz |
| --- | --- | --- | --- | --- | --- |
| Baseline | 0.17.164 | 93 | 3 | 3 | −1.44507 dB |
| Candidate | 0.17.167 | 93 | 3 | 3 | −1.44507 dB |
| Restore | 0.17.164 | 93 | 3 | 3 | −1.44507 dB |

Both releases use Project 93. Compare the returned and original Projects on the restored runtime. Keep the original and both runtimes intact.

For all public examples, set the two MCP environment variables per the [README](README.md) and run `python3 -B tests/native.py "$KIT/all"`. This checks native connectivity for the MOS examples. Only the RC measurement is self-contained. The SKY130 models and the private reference are outside this package.

## Evidence and authority

Automated rehearsal only, 14 December 2026. An unprivileged process with only loopback and no credentials reproduced all twelve RC readings and the refusal. One run took 55.79 s wall time, 37.82 CPU seconds, 610192 KiB maximum RSS and 12632352 output bytes before the summary. Offline network transfer was zero. Track provisioning bytes, retained output, repeated runs and human review hours separately. Human hours and distribution charges remain unknown. The initial setup gaps were the fresh xschem home, the local library search path and timestamp restoration. The commands above incorporate those findings.

The device reviewer checks R/C order, units and model scope. The example maintainer owns the stimulus, Spec and reference result. The plugin maintainer triages conversion failures. Each backup can reproduce, flag a discrepancy and recommend a hold. The plugin maintainer is listed in [the manifest](canvas-plugin.json). The other roles, including the human backup, await explicit consent. Report a gap on the [plugins tracker](https://github.com/cascode-ai/analog-canvas-plugins/issues) with public hashes, versions, the first failed step and sanitized diagnostics. Repository access and release authority stay with the [registry process](https://github.com/cascode-ai/analog-canvas-plugins/blob/main/CONTRIBUTING.md#merging). Technical review conveys neither permission. Prioritize a backup for model and reference changes before adding coverage. Disclose assistance and sponsorship. Apply the same comparison criteria regardless of funding.

**Human backup checklist, unsigned**

- [ ] Record the reviewed revision, plugin ZIP digest, tool versions and start time.
- [ ] Reproduce the three legs offline. Inspect the returned export, recovered export, Spec and measurements.
- [ ] Record issues, minutes, storage, recommendation and any conflicts. Sign only your own assessment.
