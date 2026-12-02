"""Virtuoso adapter: reuse virtuoso-bridge-lite, never duplicate SKILL or SSH.

The bridge must expose schematic.manifest (exact-coordinate import API).
Connection settings are explicit and separate from source and process-map data.
"""
import copy
from pathlib import Path

from bridge_v3 import BRIDGE_SCHEMA_V2, hierarchy, translate
from common import number, same_number
from project_source import PROJECT_POLICY, stored_properties, target_master

SOURCE_SCHEMA = "analog-canvas-eda-source-v2"


def bridge_api():
    try:
        from virtuoso_bridge.virtuoso.schematic import manifest
    except ImportError as error:
        raise RuntimeError("Install virtuoso-bridge-lite with schematic.manifest support in this environment") from error
    return manifest


def device_key(item):
    """The process-map device an instance takes: a MOS by polarity, a call by its subcircuit's name."""
    if item["deviceClass"] == "mos":
        return item["kind"]
    if item["deviceClass"] == "subcircuit":
        return "subcircuit:" + item["sourceSubcircuit"]["name"]
    return item["deviceClass"]


def process_devices(process_map, process):
    config = process_map["processes"][process]
    devices = dict(process_map.get("sharedDevices") or {})
    devices.update(config.get("devices") if isinstance(config.get("devices"), dict) else {
        key: value for key, value in config.items()
        if isinstance(value, dict) and "library" in value and "cell" in value})
    return devices


def unmapped_devices(source, process_map, process):
    """Every instance of the circuit whose process-map device is missing, or None."""
    devices = process_devices(process_map, process)
    missing = {}
    for item in source["instances"]:
        if device_key(item) not in devices:
            missing.setdefault(device_key(item), []).append(item["reference"])
    if missing:
        return source["cellName"] + ": missing process-map devices " + ", ".join(
            "%s (%s)" % (key, ", ".join(references)) for key, references in sorted(missing.items()))
    return None


def _drop_redundant_port_annotations(geometry):
    stubs = geometry.get("annotationStubs", [])
    if not stubs:
        return
    annotated = {stub["annotationId"] for stub in stubs}
    ports = {port["occurrenceId"]: port for port in geometry["portOccurrences"]}
    drawn = {(port["name"], port["netName"]) for occurrence, port in ports.items()
             if occurrence not in annotated and not port.get("synthesized")}
    referenced = {endpoint.get("instanceId") for route in geometry["routes"]
                  for endpoint in (route["start"], *route["steps"])}
    referenced.update(endpoint.get("instanceId") for contact in geometry["contacts"]
                      for endpoint in contact["endpoints"])

    # The Bridge labels separate wire islands with their net name. A loose
    # annotation for an existing pin must not add wire and pin geometry.
    redundant = set()
    for stub in stubs:
        occurrence = stub["annotationId"]
        port = ports.get(occurrence)
        if (port and occurrence not in referenced and not stub.get("anchorJunctionId")
                and stub["netName"] == port["netName"]
                and (port["name"], port["netName"]) in drawn):
            redundant.add(occurrence)
    geometry["annotationStubs"] = [stub for stub in stubs if stub["annotationId"] not in redundant]
    geometry["portOccurrences"] = [port for port in geometry["portOccurrences"]
                                   if port["occurrenceId"] not in redundant]


def adapt_instance(item, cell_name):
    if item["deviceClass"] == "subcircuit":
        # Bridge looks a master up by device class: each subcircuit is its own device.
        item["sourceDeviceClass"] = "subcircuit"
        item["deviceClass"] = device_key(item)
    if item.get("sourceExpandedFrom"):
        raise ValueError(cell_name + ": Bridge cannot yet resolve shared endpoints of expanded inverters")
    if item["deviceClass"] != "mos":
        return
    unit = item.get("sourceLengthUnit")
    if unit not in ("m", "um"):
        raise ValueError("MOS needs an explicit sourceLengthUnit")
    item["originalSourceParameters"] = dict(item["sourceParameters"])
    for name in item["sourceParameters"].keys() & {"w", "l"}:
        value = number(item["sourceParameters"][name], unit, "length")
        if not value.is_finite() or value <= 0:
            raise ValueError("MOS dimensions must be positive finite literals")
        # Explicit scientific SI prevents Bridge's bare-number micrometre rule.
        item["sourceParameters"][name] = format(value, "E")
    item["sourceLengthUnit"] = "m"


def prepare_manifest(source):
    """Adapt the Canvas source projection, without applying HES size policies."""
    if source.get("schema") != SOURCE_SCHEMA:
        raise ValueError("Expected a Canvas source projection, not an HES target manifest")
    result = copy.deepcopy(source)
    result["schema"] = "virtuoso-bridge-exact-schematic-v1"
    for circuit in result["circuits"]:
        geometry = circuit["sourceGeometry"]
        _drop_redundant_port_annotations(geometry)
        # Bridge's current native interface/check contract uses bidirectional pins.
        # Keep the original direction as metadata, separate from that target policy.
        for port in circuit["ports"] + geometry["portOccurrences"] + geometry.get("localBulkLabels", []):
            port.setdefault("sourceDirection", port["direction"])
            port["direction"] = "inout"
        if geometry.get("internalNetMarkers"):
            raise ValueError(circuit["cellName"] + ": Bridge does not yet preserve internal supply-marker geometry")
        ports = {port["occurrenceId"] for port in geometry["portOccurrences"]}

        def endpoint(point):
            if point.get("kind") == "terminal":
                point["kind"] = "port" if point["instanceId"] in ports else "instance"

        for route in geometry["routes"]:
            endpoint(route["start"])
            for step in route["steps"]:
                endpoint(step)
        for contact in geometry["contacts"]:
            for point in contact["endpoints"]:
                endpoint(point)
        for item in circuit["instances"]:
            adapt_instance(item, circuit["cellName"])
    return bridge_api().load_schematic_manifest(result)


def prepare_v3_manifest(cells, bindings):
    manifest = translate(cells, bindings)
    for source, circuit in zip(cells, manifest["circuits"]):
        for item in circuit["instances"]:
            try:
                adapt_instance(item, circuit["cellName"])
            except (KeyError, ValueError) as error:
                raise ValueError(f"{source.at}.instances[{item['id']}]: {error}") from error
    return bridge_api().load_schematic_manifest(manifest)


def attach_project_properties(manifest, originals, mapping, process):
    """Carry stored per-occurrence exceptions inside the prepared manifest."""
    manifest["parameterPolicy"] = PROJECT_POLICY
    devices = process_devices(mapping, process)
    for circuit in manifest["circuits"]:
        for item in circuit["instances"]:
            at = f"{circuit['cellName']}/{item['reference']}"
            device = devices[device_key(item)]
            if item["deviceClass"] == "mos":
                mapping_names = device.get("parameterMap", {})
                keys = {name.casefold(): name for name in mapping_names}
                if len(keys) != len(mapping_names):
                    raise ValueError(f"{at}: ambiguous case-insensitive MOS parameterMap")
                item["sourceParameters"] = {
                    keys.get(name.casefold(), name): value for name, value in item["sourceParameters"].items()
                }
            original = originals.get((circuit["sourceDocumentId"], item["id"]))
            if original is not None:
                properties = stored_properties(original, device, item, at)
                if properties:
                    item["projectStoredProperties"] = properties
                    item["projectPropertyMaster"] = target_master(device)


def project_process_map(manifest, process_map, process):
    if manifest.get("parameterPolicy") != PROJECT_POLICY:
        return process_map
    config = process_map["processes"][process]
    if config.get("sourceInstanceProperties"):
        raise ValueError("Project import takes stored instance properties from its verified Project manifest")
    devices = process_devices(process_map, process)
    properties = {}
    for circuit in manifest["circuits"]:
        rows = {}
        for item in circuit["instances"]:
            at = f"{circuit['cellName']}/{item['reference']}"
            device = devices.get(device_key(item))
            if item["deviceClass"] == "mos" and device and device.get("parameterOverrides"):
                raise ValueError(f"{at}: use the PDK master defaults and the Project's MOS parameters. "
                                 "Remove parameterOverrides for this master.")
            if row := item.get("projectStoredProperties"):
                if not device or target_master(device) != item.get("projectPropertyMaster"):
                    raise ValueError(f"{at}: the target master for stored Project properties changed. Prepare the Project again.")
                rows[item["id"]] = row
        if rows:
            properties[circuit["sourceDocumentId"]] = rows
    return {**process_map, "processes": {**process_map["processes"], process: {
        **config, "sourceInstanceProperties": properties,
    }}}


def plan_circuit(source, process_map, process):
    """Reject unmapped devices, dropped parameters and implicit resizing before any native work."""
    devices = process_devices(process_map, process)
    unmapped = unmapped_devices(source, process_map, process)
    if unmapped:
        raise ValueError(unmapped)
    for item in source["instances"]:
        device = devices[device_key(item)]
        params = {key: value for key, value in item.get("sourceParameters", {}).items()
                  if value not in (None, "")}
        mapping = device.get("parameterMap", {})
        missing = set(params) - set(mapping)
        if missing:
            raise ValueError(item["reference"] + ": unmapped source parameters " + ", ".join(sorted(missing)))
        overrides = device.get("parameterOverrides", {})
        for key in params.keys() & overrides.keys():
            # Bridge interprets bare w/l overrides as micrometres, not SI.
            if key in ("w", "l") and str(params[key]) != str(overrides[key]):
                raise ValueError(item["reference"] + ": dimension override must exactly match source " + key)
            if str(params[key]) != str(overrides[key]) and not same_number(params[key], overrides[key]):
                raise ValueError(item["reference"] + ": process map changes source parameter " + key)
        targets = [mapping[key] for key in set(params) | set(overrides) if key in mapping]
        if len(targets) != len(set(targets)):
            raise ValueError(item["reference"] + ": colliding target parameter names")
    return bridge_api().plan_manifest_circuit(source, process_map, process)


def child_symbols(circuits, process_map, process):
    """Resolve generated child symbols against the explicit process map."""
    ordered, calls = hierarchy(circuits)
    devices = process_devices(process_map, process)
    config = process_map["processes"][process]
    library = config["outputLibrary"]
    if not isinstance(config.get("existingChildSymbols", False), bool):
        raise ValueError("existingChildSymbols must be a boolean")
    symbols = {}
    for parent, child, call in calls:
        at = f"{parent['cellName']}/{call['reference']}"
        key = device_key(call)
        device = devices.get(key)
        if device is None:
            raise ValueError(f"{at}: missing process-map device {key!r}")
        if device["library"] != library or device["cell"] != child["cellName"]:
            raise ValueError(f"{at}: {key!r} must target child symbol {library}/{child['cellName']}")
        pins = {port["name"] for port in child["ports"]}
        if {node["pinName"] for node in call["nodes"]} != pins:
            raise ValueError(f"{at}: call pins disagree with the generated child symbol")
        if any(target != pin for pin, target in (device.get("pinMap") or {}).items() if pin in pins):
            raise ValueError(f"{at}: the process map may not rename generated child pins")
        if set(device["pinOffsets"]) != pins:
            raise ValueError(f"{at}: pinOffsets must cover every generated child pin exactly")
        view = device.get("view", "symbol")
        child_id = child["sourceDocumentId"]
        target = symbols.setdefault(child_id, {"view": view, "devices": {}})
        if target["view"] != view:
            raise ValueError(f"{at}: callers of {child['cellName']!r} select different symbol views")
        if any(entry["pinOffsets"] != device["pinOffsets"] for entry in target["devices"].values()):
            raise ValueError(f"{at}: callers of {child['cellName']!r} disagree on symbol pin offsets")
        target["devices"][key] = device
    return ordered, symbols


class Virtuoso:
    name = "virtuoso"

    def __init__(self, manifest, process_map, process, *, client=None, env_file=None, profile=None):
        self.api = bridge_api()
        self.manifest = self.api.load_schematic_manifest(manifest)
        self.process_map = self.api.load_process_map(process_map)
        if process not in self.process_map["processes"]:
            raise ValueError("Unknown process: " + process)
        self.process_map = project_process_map(self.manifest, self.process_map, process)
        self.process = process
        self.library = self.process_map["processes"][process]["outputLibrary"]
        self.native_connectivity = self.manifest["schema"] == BRIDGE_SCHEMA_V2
        self.symbols = {}
        if self.native_connectivity:
            self.manifest["circuits"], self.symbols = child_symbols(self.manifest["circuits"], self.process_map, process)
        self.schedule(self.manifest["circuits"])
        self.client = client
        self.env_file = Path(env_file).resolve() if env_file is not None else None
        self.profile = profile
        self.emit = lambda phase, cell, **details: None
        self._ready = False
        if client is None and (self.env_file is None or not self.env_file.is_file()):
            raise ValueError("Provide an explicit Bridge environment file or an existing client")

    def schedule(self, sources):
        if self.native_connectivity:
            config = self.process_map["processes"][self.process]
            self.pending_symbols = set()
            if not config.get("existingChildSymbols", False):
                self.pending_symbols = {source["sourceDocumentId"] for source in sources} & self.symbols.keys()
            self.selected_devices = {device_key(instance) for source in sources for instance in source["instances"]}

    def audit_devices(self, devices):
        config = {**self.process_map["processes"][self.process], "devices": devices}
        subset = {**self.process_map, "sharedDevices": {}, "processes": {self.process: config}}
        return self.api.validate_process_master_offsets(self.client, subset, [self.process])

    def preflight(self, source):
        if source not in self.manifest["circuits"]:
            raise ValueError("Circuit is not part of the validated manifest")
        plan_circuit(source, self.process_map, self.process)

    def open(self):
        if self.client is None:
            from virtuoso_bridge import VirtuosoClient
            from virtuoso_bridge.env import set_runtime_env_file
            set_runtime_env_file(str(self.env_file))
            self.client = VirtuosoClient.from_env(profile=self.profile)
        if self.native_connectivity:
            devices = process_devices(self.process_map, self.process)
            generated = {key for child in self.pending_symbols for key in self.symbols[child]["devices"]}
            self.audit_devices({key: devices[key] for key in self.selected_devices - generated})
        else:
            self.api.validate_process_master_offsets(self.client, self.process_map, [self.process])
        self._ready = True

    def import_one(self, source):
        if not self._ready:
            raise RuntimeError("Open and audit the target session before importing")
        # Keep the bridge's staged check/readback/rollback transaction intact.
        _, result = self.api.import_manifest_circuit(
            self.client, source, self.process_map, self.process,
            verify=True, overwrite=False)
        return result

    def verify_one(self, source, result):
        # import_manifest_circuit already verifies the installed cell. Do not
        # replace its adjusted layout with a fresh, unadjusted geometry plan.
        if result.get("cellName") != source["cellName"] or result.get("library") != self.library:
            raise ValueError("Bridge returned a different import target")
        verification = result.get("verification")
        if not isinstance(verification, dict) or verification.get("passed") is not True:
            raise ValueError("Bridge did not verify the installed cell")
        if self.native_connectivity and source["sourceDocumentId"] in self.pending_symbols:
            target = self.symbols[source["sourceDocumentId"]]
            cell, view = source["cellName"], target["view"]
            self.emit("symbol-generation", cell, library=self.library, view=view)
            self.client.symbol.generate_from_schematic(self.library, cell, symbol_view=view, overwrite=False)
            checks = self.audit_devices(target["devices"])
            self.pending_symbols.remove(source["sourceDocumentId"])
            verification = {**verification, "symbol": {"view": view, "masterChecks": checks}}
        return verification
