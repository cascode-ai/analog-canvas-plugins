"""Validate EDA Source v3 identities and assemble the Cells of a hierarchy."""

from graphlib import CycleError, TopologicalSorter
from math import isfinite


SOURCE_SCHEMA_V3 = "analog-canvas-eda-source-v3"


def object_at(value, at):
    if not isinstance(value, dict):
        raise ValueError(f"{at}: expected an object")
    return value


def text_at(value, at):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{at}: expected a nonempty string")
    return value


def rows_at(value, at):
    if not isinstance(value, list):
        raise ValueError(f"{at}: expected an array")
    return [object_at(row, f"{at}[{index}]") for index, row in enumerate(value)]


def keyed(value, key, at):
    result = {}
    for index, row in enumerate(rows_at(value, at)):
        identity = text_at(row.get(key), f"{at}[{index}].{key}")
        if identity in result:
            raise ValueError(f"{at}: duplicate {key} {identity!r}")
        result[identity] = row
    return result


def point_at(value, at):
    point = object_at(value, at)
    for axis in ("x", "y"):
        component = point.get(axis)
        try:
            finite = type(component) in (int, float) and isfinite(component)
        except OverflowError:
            finite = False
        if not finite:
            raise ValueError(f"{at}.{axis}: expected a finite number")


def transform_at(value, at):
    transform = object_at(value, at)
    rotation = transform.get("rotation")
    if type(rotation) not in (int, float) or rotation not in (0, 90, 180, 270):
        raise ValueError(f"{at}.rotation: expected a quarter turn")
    if transform.get("mirror") not in ("none", "horizontal", "vertical", "both"):
        raise ValueError(f"{at}.mirror: expected a Canvas mirror")


class Cell:
    def __init__(self, path, source):
        circuits = rows_at(source.get("circuits"), f"{path}: circuits")
        if len(circuits) != 1:
            raise ValueError(f"{path}: an EDA Source v3 file must contain exactly one Cell")
        self.raw = circuits[0]
        self.name = text_at(self.raw.get("cellName"), f"{path}: circuits[0].cellName")
        self.at = f"{path}: {self.name}"
        self.document_id = text_at(self.raw.get("sourceDocumentId"), f"{self.at}.sourceDocumentId")
        self.nets = keyed(self.raw.get("nets"), "id", f"{self.at}.nets")
        self.ports = keyed(self.raw.get("ports"), "id", f"{self.at}.ports")
        self.instances = keyed(self.raw.get("instances"), "id", f"{self.at}.instances")
        self.groups = keyed(self.raw.get("instanceGroups"), "id", f"{self.at}.instanceGroups")
        self.geometry = object_at(self.raw.get("sourceGeometry"), f"{self.at}.sourceGeometry")

    def net(self, value, at):
        identity = text_at(value, at)
        if identity not in self.nets:
            raise ValueError(f"{at}: unknown Net {identity!r} in this Cell")
        return identity

    def check_nets_and_ports(self):
        for net_id, net in self.nets.items():
            at = f"{self.at}.nets[{net_id}]"
            for field in ("name", "netlistName", "scope"):
                text_at(net.get(field), f"{at}.{field}")
            for index, alias in enumerate(rows_at(net.get("aliases"), f"{at}.aliases")):
                for field in ("name", "scope"):
                    text_at(alias.get(field), f"{at}.aliases[{index}].{field}")
        for port_id, port in self.ports.items():
            at = f"{self.at}.ports[{port_id}]"
            text_at(port.get("name"), f"{at}.name")
            directions = ("input", "output", "inout", "passive")
            if port.get("direction") not in directions:
                raise ValueError(f"{at}.direction: expected a port direction")
            if port.get("sourceDirection") not in (*directions, "generated-supply"):
                raise ValueError(f"{at}.sourceDirection: expected a port direction or generated supply")
            members = keyed(port.get("members"), "id", f"{at}.members")
            if not members:
                raise ValueError(f"{at}.members: a port needs at least one member")
            if len(members) == 1 and port_id not in members:
                raise ValueError(f"{at}.members: a scalar member must use its port ID")
            if port["sourceDirection"] == "generated-supply" and (port["direction"] != "inout" or len(members) != 1):
                raise ValueError(f"{at}: a generated supply must be a scalar inout port")
            for member_id, member in members.items():
                text_at(member.get("name"), f"{at}.members[{member_id}].name")
                self.net(member.get("netId"), f"{at}.members[{member_id}].netId")

    def check_groups(self):
        by_member = {}
        for group_id, group in self.groups.items():
            at = f"{self.at}.instanceGroups[{group_id}]"
            members = group.get("memberIds")
            if not isinstance(members, list) or not members:
                raise ValueError(f"{at}.memberIds: expected an ordered member list")
            if type(group.get("collapsed")) is not bool:
                raise ValueError(f"{at}.collapsed: expected a boolean")
            if members[0] != group.get("leaderId"):
                raise ValueError(f"{at}.leaderId: must be the first ordered member")
            for index, member_id in enumerate(members):
                identity = text_at(member_id, f"{at}.memberIds[{index}]")
                if identity not in self.instances:
                    raise ValueError(f"{at}.memberIds[{index}]: unknown instance {identity!r}")
                if identity in by_member:
                    raise ValueError(f"{at}.memberIds[{index}]: instance {identity!r} already belongs to a group")
                by_member[identity] = group
        return by_member

    def check_instances(self, documents):
        groups_by_member = self.check_groups()
        dependencies = {}
        references = set()
        for instance_id, item in self.instances.items():
            at = f"{self.at}.instances[{instance_id}]"
            reference = text_at(item.get("reference"), f"{at}.reference")
            if reference in references:
                raise ValueError(f"{at}.reference: duplicate instance reference {reference!r}")
            references.add(reference)
            kind = text_at(item.get("deviceClass"), f"{at}.deviceClass")
            if kind != "subcircuit" and item.get("sourceSubcircuit") is not None:
                raise ValueError(f"{at}.sourceSubcircuit: only subcircuit instances can declare a call")
            nodes = rows_at(item.get("nodes"), f"{at}.nodes")
            group = groups_by_member.get(instance_id)
            if item.get("sourcePosition") is None:
                if not group or not group["collapsed"] or instance_id == group["leaderId"]:
                    raise ValueError(f"{at}.sourcePosition: only a collapsed follower can be unplaced")
                if "sourcePosition" not in item or "sourceTransform" not in item or item["sourceTransform"] is not None:
                    raise ValueError(f"{at}: an unplaced follower needs null sourcePosition and sourceTransform")
                for index, node in enumerate(nodes):
                    if "sourcePoint" not in node or node["sourcePoint"] is not None:
                        raise ValueError(f"{at}.nodes[{index}].sourcePoint: an unplaced follower needs a null contact")
            else:
                point_at(item["sourcePosition"], f"{at}.sourcePosition")
                transform_at(item.get("sourceTransform"), f"{at}.sourceTransform")
            for index, node in enumerate(nodes):
                here = f"{at}.nodes[{index}]"
                text_at(node.get("pinName"), f"{here}.pinName")
                text_at(node.get("sourcePinName"), f"{here}.sourcePinName")
                self.net(node.get("netId"), f"{here}.netId")
                if node.get("terminal") is not None:
                    terminal = object_at(node["terminal"], f"{here}.terminal")
                    for field in ("id", "name", "memberId"):
                        text_at(terminal.get(field), f"{here}.terminal.{field}")
                if "sourcePoint" not in node:
                    raise ValueError(f"{here}.sourcePoint: required")
                if item["sourcePosition"] is not None:
                    point_at(node["sourcePoint"], f"{here}.sourcePoint")
            if kind == "subcircuit":
                child = self.check_call(item, nodes, documents, at)
                if child is not None:
                    dependencies[child.document_id] = None
        return list(dependencies)

    def check_call(self, instance, nodes, documents, at):
        sub = object_at(instance.get("sourceSubcircuit"), f"{at}.sourceSubcircuit")
        text_at(sub.get("name"), f"{at}.sourceSubcircuit.name")
        if sub.get("kind") == "external":
            text_at(sub.get("definitionId"), f"{at}.sourceSubcircuit.definitionId")
            return None
        if sub.get("kind") != "cell":
            raise ValueError(f"{at}.sourceSubcircuit.kind: expected cell or external")
        target = text_at(sub.get("documentId"), f"{at}.sourceSubcircuit.documentId")
        child = documents.get(target)
        if child is None:
            raise ValueError(f"{at}.sourceSubcircuit.documentId: missing child export {target!r}")
        expected = {(port_id, member["id"]) for port_id, port in child.ports.items() for member in port["members"]}
        seen = set()
        for index, node in enumerate(nodes):
            here = f"{at}.nodes[{index}].terminal"
            terminal = object_at(node.get("terminal"), here)
            terminal_id = text_at(terminal.get("id"), f"{here}.id")
            member_id = text_at(terminal.get("memberId"), f"{here}.memberId")
            key = (terminal_id, member_id)
            if key not in expected:
                raise ValueError(f"{here}: member {member_id!r} is outside child terminal {terminal_id!r} of {child.name}")
            if key in seen:
                raise ValueError(f"{here}: child terminal member {member_id!r} is connected more than once")
            seen.add(key)
        if expected != seen:
            missing = ", ".join(f"{port}:{member}" for port, member in sorted(expected - seen))
            raise ValueError(f"{at}: call width for child {child.name} omits {missing}")
        return child


class Drawing:
    def __init__(self, cell):
        self.cell = cell
        self.at = f"{cell.at}.sourceGeometry"
        self.occurrences = keyed(cell.geometry.get("portOccurrences"), "occurrenceId", f"{self.at}.portOccurrences")
        self.markers = keyed(cell.geometry.get("internalNetMarkers"), "occurrenceId", f"{self.at}.internalNetMarkers")
        self.ports = {key: {member["id"]: member["netId"] for member in port["members"]}
                      for key, port in cell.ports.items()}
        self.junctions = {}
        for key, row in keyed(cell.geometry.get("junctions"), "id", f"{self.at}.junctions").items():
            at = f"{self.at}.junctions[{key}]"
            point_at(row.get("sourcePoint"), f"{at}.sourcePoint")
            self.junctions[key] = self.signals(row, at)
        self.groups = {group["leaderId"]: group["memberIds"] for group in cell.groups.values()}
        for key, occurrence in self.occurrences.items():
            at = f"{self.at}.portOccurrences[{key}]"
            port_id = text_at(occurrence.get("portId"), f"{at}.portId")
            if port_id not in self.ports:
                raise ValueError(f"{at}.portId: unknown formal port {port_id!r}")
            point_at(occurrence.get("sourcePoint"), f"{at}.sourcePoint")
            transform_at(occurrence.get("sourceTransform"), f"{at}.sourceTransform")
        for key, marker in self.markers.items():
            at = f"{self.at}.internalNetMarkers[{key}]"
            if key in self.occurrences:
                raise ValueError(f"{at}: occurrence ID is also a formal port occurrence")
            self.cell.net(marker.get("netId"), f"{at}.netId")
            text_at(marker.get("sourceSymbolId"), f"{at}.sourceSymbolId")
            point_at(marker.get("sourcePoint"), f"{at}.sourcePoint")
            transform_at(marker.get("sourceTransform"), f"{at}.sourceTransform")

    def signals(self, row, at):
        if "members" not in row:
            return {None: self.cell.net(row.get("netId"), f"{at}.netId")}
        if "netId" in row:
            raise ValueError(f"{at}: specify a scalar Net or ordered members")
        bits = keyed(row["members"], "id", f"{at}.members")
        if not bits:
            raise ValueError(f"{at}.members: the ordered member list is empty")
        return {key: self.cell.net(bit.get("netId"), f"{at}.members[{key}].netId") for key, bit in bits.items()}

    def terminal_nodes(self, point, at, member_id):
        instance_id = text_at(point.get("instanceId"), f"{at}.instanceId")
        if instance_id not in self.cell.instances:
            raise ValueError(f"{at}.instanceId: unknown instance {instance_id!r}")
        pin = text_at(point.get("pinName"), f"{at}.pinName")
        if member_id is not None and member_id in self.groups.get(instance_id, ()):
            instance_id, member_id = member_id, None
        nodes = self.cell.instances[instance_id]["nodes"]
        pins = [node for node in nodes if node["sourcePinName"] == pin]
        if not pins:
            pins = [node for node in nodes if node["pinName"] == pin]
        if member_id is not None:
            pins = [node for node in pins if (node.get("terminal") or {}).get("memberId") == member_id]
        if not pins:
            raise ValueError(f"{at}: unknown terminal for instance {instance_id!r}, pin {pin!r}, member {member_id!r}")
        return instance_id, pins

    def endpoint(self, value, at, net_id, lane=None, *, drawn=True):
        point = object_at(value, at)
        if drawn or "sourcePoint" not in point or point["sourcePoint"] is not None:
            point_at(point.get("sourcePoint"), f"{at}.sourcePoint")
        selected = point.get("memberId")
        if selected is not None:
            text_at(selected, f"{at}.memberId")
        if lane is not None and selected is not None and lane != selected:
            raise ValueError(f"{at}.memberId: route lane {lane!r} disagrees with selected member {selected!r}")
        member = lane if lane is not None else selected
        kind = point.get("kind")
        if kind == "terminal":
            _, pins = self.terminal_nodes(point, at, member)
            nets = {node["netId"] for node in pins}
            if len(nets) != 1:
                raise ValueError(f"{at}: select one terminal member for pin {point['pinName']!r}, "
                                 f"which carries Nets {', '.join(sorted(nets))}")
            actual = next(iter(nets))
        else:
            if kind == "port":
                key = text_at(point.get("occurrenceId"), f"{at}.occurrenceId")
                if key in self.occurrences:
                    choices = self.ports[self.occurrences[key]["portId"]]
                elif key in self.markers:
                    choices = {None: self.markers[key]["netId"]}
                else:
                    raise ValueError(f"{at}.occurrenceId: unknown port occurrence {key!r}")
            elif kind == "junction":
                key = text_at(point.get("junctionId"), f"{at}.junctionId")
                if key not in self.junctions:
                    raise ValueError(f"{at}.junctionId: unknown junction {key!r}")
                choices = self.junctions[key]
            else:
                raise ValueError(f"{at}.kind: expected terminal, port or junction")
            if member is None and len(choices) == 1:
                actual = next(iter(choices.values()))
            elif member in choices:
                actual = choices[member]
            else:
                raise ValueError(f"{at}.memberId: unknown or missing member {member!r} of {key!r}")
        if actual != net_id:
            raise ValueError(f"{at}: connects to Net {actual!r}, expected {net_id!r}")

    def check_routes(self):
        routes = keyed(self.cell.geometry.get("routes"), "id", f"{self.at}.routes")
        for key, route in routes.items():
            at = f"{self.at}.routes[{key}]"
            signals = self.signals(route, at)
            steps = rows_at(route.get("steps"), f"{at}.steps")
            if not steps:
                raise ValueError(f"{at}.steps: expected a route end")
            points = [(f"{at}.start", route.get("start"))]
            for index, step in enumerate(steps):
                here = f"{at}.steps[{index}]"
                if step.get("kind") == "bend":
                    point_at(step.get("position"), f"{here}.position")
                else:
                    points.append((here, step))
            if None in signals:
                for here, point in points:
                    self.endpoint(point, here, signals[None])
                continue
            if len(points) != 2 or steps[-1].get("kind") == "bend":
                raise ValueError(f"{at}: an aggregate route needs one start and one end")
            endpoints = set(), set()
            for lane in route["members"]:
                lane_at = f"{at}.members[{lane['id']}]"
                for side, (here, point), used in zip(("start", "end"), points, endpoints):
                    field = side + "MemberId"
                    member = text_at(lane.get(field), f"{lane_at}.{field}")
                    if member in used:
                        raise ValueError(f"{lane_at}.{field}: member {member!r} already has a route lane")
                    used.add(member)
                    self.endpoint(point, f"{here} for lane {lane['id']!r}", signals[lane["id"]], member)

    def check_connections(self):
        keyed(self.cell.geometry.get("contacts"), "id", f"{self.at}.contacts")
        for field in ("contacts", "unrouted"):
            for index, row in enumerate(rows_at(self.cell.geometry.get(field), f"{self.at}.{field}")):
                at = f"{self.at}.{field}[{index}]"
                net_id = self.cell.net(row.get("netId"), f"{at}.netId")
                endpoints = rows_at(row.get("endpoints"), f"{at}.endpoints")
                if len(endpoints) < (2 if field == "contacts" else 1):
                    raise ValueError(f"{at}.endpoints: incomplete connection")
                for offset, point in enumerate(endpoints):
                    self.endpoint(point, f"{at}.endpoints[{offset}]", net_id, drawn=field == "contacts")


def dependency_order(graph, label):
    try:
        return list(TopologicalSorter(graph).static_order())
    except CycleError as error:
        trace = " -> ".join(label(key) for key in error.args[1])
        raise ValueError(f"Cell calls create a cycle: {trace}") from None


def assemble_cells(inputs):
    """Take (file, parsed v3 projection) pairs and return a child-first Cell list."""
    documents, names = {}, {}
    for path, source in inputs:
        cell = Cell(path, source)
        for key, index, label in ((cell.document_id, documents, "sourceDocumentId"),
                                  (cell.name, names, "cellName")):
            if key in index:
                raise ValueError(f"{cell.at}: duplicate {label} {key!r}, also in {index[key].at}")
            index[key] = cell
        cell.check_nets_and_ports()
    if not documents:
        raise ValueError("Provide at least one EDA Source v3 Cell")
    graph = {key: cell.check_instances(documents) for key, cell in documents.items()}
    for cell in documents.values():
        cell.drawing = Drawing(cell)
        cell.drawing.check_routes()
        cell.drawing.check_connections()
    order = dependency_order(graph, lambda key: documents[key].at)
    return [documents[key] for key in order]
