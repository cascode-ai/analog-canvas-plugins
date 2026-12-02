"""Translate validated EDA Source v3 to the native Bridge manifest."""

from copy import deepcopy
import re

from eda_source_v3 import dependency_order, keyed, object_at, text_at


BRIDGE_SCHEMA_V2 = "virtuoso-bridge-exact-schematic-v2"
REVERSE_BINDINGS = "virtuoso-reverse-bindings-v1"
ARRAY_MEMBER = re.compile(r"(.+)<(-?\d+)>")


def _scoped_name(name, scope, at):
    if scope == "global":
        return name if name.endswith("!") else name + "!"
    if scope == "local" and not name.endswith("!"):
        return name
    raise ValueError(f"{at}: {name!r} with scope {scope!r} cannot be represented as a Virtuoso net")


def _net_names(cell):
    names, aliases, used = {}, {}, {}
    for identity, net in cell.nets.items():
        at = f"{cell.at}.nets[{identity}]"
        name = _scoped_name(net["name"], net["scope"], at)
        if name in used:
            raise ValueError(f"{at}: Virtuoso net {name!r} already represents Net {used[name]!r}")
        names[identity], used[name] = name, identity
        display = list(dict.fromkeys(_scoped_name(alias["name"], alias["scope"], f"{at}.aliases")
                                     for alias in net["aliases"]))
        display = [alias for alias in display if alias != name]
        if display:
            aliases[name] = display
    return names, aliases


def _signal(names):
    return {"netName": names[0]} if len(names) == 1 else {"netNames": names}


def _terminal_key(node):
    terminal = node.get("terminal")
    return ("terminal", terminal["id"]) if terminal else ("pin", node["pinName"])


def _claim_id(identity, reserved):
    while identity in reserved:
        identity += "#"
    reserved.add(identity)
    return identity


def _node(source_nodes, target_pin, names, at):
    first = source_nodes[0]
    if any(node["sourcePinName"] != first["sourcePinName"] or node["sourcePoint"] != first["sourcePoint"]
           for node in source_nodes):
        raise ValueError(f"{at}: members of target pin {target_pin!r} use different source contacts")
    return {"sourcePinName": first["sourcePinName"], "pinName": target_pin,
            "sourcePoint": first["sourcePoint"], **_signal([names[node["netId"]] for node in source_nodes])}


def _nodes(instance, documents, names, at):
    source_nodes = instance["nodes"]
    target = instance.get("sourceSubcircuit") or {}
    if target.get("kind") == "cell":
        child = documents[target["documentId"]]
        by_member = {(node["terminal"]["id"], node["terminal"]["memberId"]): node for node in source_nodes}
        grouped = {("terminal", port_id): (port["name"], [by_member[(port_id, member["id"])]
                                                          for member in port["members"]])
                   for port_id, port in child.ports.items()}
    else:
        grouped = {}
        for node in source_nodes:
            terminal = node.get("terminal")
            key = _terminal_key(node)
            target_pin = terminal["name"] if terminal else node["pinName"]
            name, members = grouped.setdefault(key, (target_pin, []))
            if name != target_pin:
                raise ValueError(f"{at}: terminal {key[1]!r} has conflicting target names")
            if members and (not terminal or any(member["terminal"]["memberId"] == terminal["memberId"]
                                                for member in members)):
                raise ValueError(f"{at}: repeated node for target pin {target_pin!r}")
            members.append(node)
    nodes = {key: _node(members, target_pin, names, at) for key, (target_pin, members) in grouped.items()}
    reserved = {node["sourcePinName"] for node in nodes.values()}
    seen = set()
    for node in nodes.values():
        pin = node["sourcePinName"]
        if pin in seen:
            # Bridge addresses one physical pin per anchor. The wire member still selects the formal node.
            node["sourcePinName"] = _claim_id(node["pinName"], reserved)
        seen.add(pin)
    return nodes


def read_bindings(inputs):
    """Index resolved native members using the existing reverse-bindings report."""
    documents = {}
    for path, data in inputs:
        if object_at(data, path).get("format") != REVERSE_BINDINGS:
            raise ValueError(f"{path}: expected {REVERSE_BINDINGS}")
        for key, document in keyed(data.get("documents"), "documentId", f"{path}: documents").items():
            at = f"{path}: documents[{key}].resolved"
            target = documents.setdefault(key, {})
            for identity, row in keyed(document.get("resolved"), "instanceId", at).items():
                if identity in target:
                    raise ValueError(f"{at}: multiple reverse-binding rows for instance {identity!r}")
                target[identity] = row
    return documents


def _array_reference(cell, group, bindings, at):
    instances = [cell.instances[key] for key in group["memberIds"]]
    references = [instance["reference"] for instance in instances]
    if all(key in bindings for key in group["memberIds"]):
        evidence = [bindings[key] for key in group["memberIds"]]
        source_ids = set()
        for row, instance in zip(evidence, instances):
            current = object_at(row.get("current"), f"{at}: reverse-binding current instance")
            if current.get("groupId") != group["id"] or current.get("reference") != instance["reference"]:
                raise ValueError(f"{at}: reverse-binding for {instance['id']!r} does not match the exported group")
            source_ids.add(text_at(row.get("sourceInstanceId"), f"{at}: reverse-binding sourceInstanceId"))
        if len(source_ids) != 1:
            raise ValueError(f"{at}: members span multiple original OA arrays")
        references = [text_at(row.get("memberName"), f"{at}: reverse-binding memberName") for row in evidence]
    members = [ARRAY_MEMBER.fullmatch(reference) for reference in references]
    if len(members) < 2 or not all(members):
        raise ValueError(f"{at}: native range needs ordered indexed members or their --reverse-bindings evidence")
    prefixes = {match[1] for match in members}
    indices = [int(match[2]) for match in members]
    step = indices[1] - indices[0]
    if len(prefixes) != 1 or abs(step) != 1 or any(b - a != step for a, b in zip(indices, indices[1:])):
        raise ValueError(f"{at}: the native range indices must be contiguous in memberIds order")
    return f"{members[0][1]}<{members[0][2]}:{members[-1][2]}>"


def _instance_groups(cell, bindings):
    groups = []
    for identity, group in cell.groups.items():
        at = f"{cell.at}.instanceGroups[{identity}]"
        if not group["collapsed"]:
            raise ValueError(f"{at}: the native manifest requires a collapsed array")
        groups.append({"id": identity, "leaderId": group["leaderId"], "memberIds": group["memberIds"],
                       "collapsed": True, "reference": _array_reference(cell, group, bindings, at)})
    return groups


def _drawing(cell, ports, names, terminals):
    drawing = cell.geometry
    port_by_id = {port["id"]: port for port in ports}
    occurrences = {}
    for row in drawing["portOccurrences"]:
        formal = port_by_id[row["portId"]]
        occurrence = {key: value for key, value in row.items() if key not in ("portId", "sourcePoint")}
        occurrence.update(sourcePosition=row["sourcePoint"], name=formal["name"], direction=formal["direction"],
                          sourceDirection=formal["sourceDirection"])
        occurrences[row["occurrenceId"]] = occurrence

    def signal(row):
        values = [member["netId"] for member in row["members"]] if "members" in row else [row["netId"]]
        return {**{key: value for key, value in row.items() if key not in ("netId", "members")},
                **_signal([names[identity] for identity in values])}

    junctions = []
    for row in drawing["junctions"]:
        junction = signal(row)
        junction["sourcePosition"] = junction.pop("sourcePoint")
        junctions.append(junction)
    markers = {}
    ids = set(cell.drawing.junctions)
    for identity, marker in cell.drawing.markers.items():
        markers[identity] = _claim_id(f"marker:{identity}", ids)
        junctions.append({"id": markers[identity], "sourcePosition": marker["sourcePoint"],
                          "netName": names[marker["netId"]]})

    def endpoint(point, at, members=()):
        kind = point["kind"]
        if kind == "bend":
            return deepcopy(point)
        result = {key: value for key, value in point.items() if key not in ("memberId", "occurrenceId")}
        if kind == "terminal":
            anchors = []
            for member in members or (point.get("memberId"),):
                instance, nodes = cell.drawing.terminal_nodes(point, at, member)
                anchors.append({terminals[instance][_terminal_key(node)]["sourcePinName"] for node in nodes})
            shared = set.intersection(*anchors)
            if not shared:
                raise ValueError(f"{at}: aggregate lanes cannot land on one native pin")
            preferred = point["pinName"]
            result.update(kind="instance", pinName=preferred if preferred in shared else min(shared))
        elif kind == "port":
            identity = point["occurrenceId"]
            if identity in markers:
                result.update(kind="junction", junctionId=markers[identity])
            else:
                result.update(instanceId=identity, pinName=occurrences[identity]["name"])
        return result

    routes = []
    for row in drawing["routes"]:
        at = f"{cell.drawing.at}.routes[{row['id']}]"
        lanes = row.get("members", ())
        start = endpoint(row["start"], f"{at}.start", tuple(lane["startMemberId"] for lane in lanes))
        end_members = tuple(lane["endMemberId"] for lane in lanes)
        steps = [endpoint(point, f"{at}.steps[{index}]", end_members) for index, point in enumerate(row["steps"])]
        routes.append({**signal(row), "start": start, "steps": steps})
    contacts = []
    for row in drawing["contacts"]:
        at = f"{cell.drawing.at}.contacts[{row['id']}]"
        contacts.append({**signal(row), "endpoints": [endpoint(point, f"{at}.endpoints[{index}]")
                         for index, point in enumerate(row["endpoints"])]})
    result = {**drawing, "portOccurrences": list(occurrences.values()), "junctions": junctions,
              "routes": routes, "contacts": contacts}
    # Unrouted groups describe declared connectivity. The Bridge binds the nodes
    # without inventing overlapping scalar stubs at aggregate contacts.
    result.pop("unrouted")
    for field in ("annotationStubs", "localBulkLabels", "localBulkShorts"):
        if field in drawing:
            result[field] = [signal(row) for row in drawing[field]]
    return result



def _scalar_references(cell, bindings):
    """Use the recorded OA names for still-matching, ungrouped occurrences."""
    grouped = {identity for group in cell.groups.values() for identity in group["memberIds"]}
    references = {}
    for identity, item in cell.instances.items():
        if identity in grouped or identity not in bindings:
            continue
        row = bindings[identity]
        at = f"{cell.at}.instances[{identity}]: reverse binding"
        current = object_at(row.get("current"), at)
        if current.get("reference") != item["reference"] or current.get("groupId") is not None:
            raise ValueError(f"{at} does not match the exported scalar occurrence")
        text_at(row.get("sourceInstanceId"), f"{at}.sourceInstanceId")
        references[item["reference"]] = text_at(row.get("memberName"), f"{at}.memberName")
    return references


def translate(cells, bindings):
    """Return the native manifest, retaining document identity for symbol planning."""
    documents = {cell.document_id: cell for cell in cells}
    circuits = []
    for cell in cells:
        names, aliases = _net_names(cell)
        ports = []
        for port in cell.ports.values():
            direction = port["direction"]
            ports.append({**{key: value for key, value in port.items() if key not in ("members", "direction")},
                          "direction": "inout" if direction == "passive" else direction,
                          **_signal([names[member["netId"]] for member in port["members"]])})
        cell_bindings = bindings.get(cell.document_id, {})
        references = _scalar_references(cell, cell_bindings)
        terminals = {identity: _nodes(item, documents, names, f"{cell.at}.instances[{identity}]")
                     for identity, item in cell.instances.items()}
        instances = [{**deepcopy(item), "reference": references.get(item["reference"], item["reference"]),
                      "nodes": list(terminals[identity].values())}
                     for identity, item in cell.instances.items()]
        geometry = _drawing(cell, ports, names, terminals)
        for field in ("localBulkLabels", "localBulkShorts"):
            for row in geometry.get(field, []):
                row["reference"] = references.get(row["reference"], row["reference"])
        result = {**cell.raw, "nativeConnectivity": True, "nets": list(names.values()), "netAliases": aliases,
                  "ports": ports, "instances": instances, "sourceGeometry": geometry,
                  "instanceGroups": _instance_groups(cell, cell_bindings)}
        circuits.append(result)
    return {"schema": BRIDGE_SCHEMA_V2, "circuits": circuits}


def hierarchy(circuits):
    documents = keyed(circuits, "sourceDocumentId", "manifest.circuits")
    calls, graph = [], {identity: {} for identity in documents}
    for identity, parent in documents.items():
        for instance in parent["instances"]:
            target = instance.get("sourceSubcircuit") or {}
            if target.get("kind") != "cell":
                continue
            at = f"{parent['cellName']}/{instance['reference']}.sourceSubcircuit.documentId"
            child_id = text_at(target.get("documentId"), at)
            if child_id not in documents:
                raise ValueError(f"{at}: missing child {child_id!r} from the prepared manifest")
            graph[identity][child_id] = None
            calls.append((parent, documents[child_id], instance))
    order = dependency_order(graph, lambda key: documents[key]["cellName"])
    return [documents[key] for key in order], calls
