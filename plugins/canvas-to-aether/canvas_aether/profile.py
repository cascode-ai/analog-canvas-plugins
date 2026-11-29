"""Validate the declarative mapping before using any of its rules."""

from .values import _UNITS, number


def fields(entry, required, optional, where):
    if not isinstance(entry, dict):
        raise ValueError(f"{where}: expected an object")
    missing = set(required) - entry.keys()
    unknown = entry.keys() - set(required) - set(optional)
    if missing or unknown:
        raise ValueError(f"{where}: missing fields {sorted(missing)}, unknown fields {sorted(unknown)}")


def validate_profile(profile):
    fields(profile, ("schemaVersion", "technology", "spacingFactor", "devices"), ("cellNames",), "profile")
    if type(profile["schemaVersion"]) is not int or profile["schemaVersion"] != 1:
        raise ValueError("Expected Aether PDK profile schemaVersion 1")
    if not isinstance(profile["devices"], dict) or not profile["devices"]:
        raise ValueError("Expected at least one device mapping")
    for kind, device in profile["devices"].items():
        fields(device, ("master", "pins", "pinOffsets", "anchorPins", "symbolBasis", "inputs", "outputs"),
               ("models",), kind)
        if "models" in device and (not isinstance(device["models"], list)
                                    or not all(isinstance(m, str) for m in device["models"])):
            raise ValueError(f"{kind}: models must be an array of source model names")
        inputs = device["inputs"]
        for name, rule in inputs.items():
            fields(rule, (), ("quantity", "positive", "integer", "min", "max", "default", "optional", "equals"), name)
            if "quantity" in rule and rule["quantity"] not in _UNITS:
                raise ValueError(f"{name}: unknown physical quantity")
            check_flags(rule, ("positive", "integer", "optional"))
        seen = set()
        for rule in device["outputs"]:
            fields(rule, ("field",), ("source", "literal", "divideBy", "scale", "positive", "integer",
                                      "min", "max", "write", "check"), kind)
            field = rule["field"]
            if not isinstance(field, str) or not field or field in seen:
                raise ValueError(f"{kind}: empty or duplicate output field {field}")
            seen.add(field)
            check_flags(rule, ("write", "check", "positive", "integer"))
            if ("literal" in rule) == ("source" in rule):
                raise ValueError(f"{field}: specify one source or literal")
            if "literal" in rule:
                if set(rule) - {"field", "literal", "write", "check"} or not isinstance(rule["literal"], str):
                    raise ValueError(f"{field}: expected a string literal without arithmetic")
            for key in ("source", "divideBy"):
                if key in rule and (rule[key] not in inputs or "equals" in inputs[rule[key]]):
                    raise ValueError(f"{field}: {key} must reference a numeric input")
            if "scale" in rule:
                number(rule["scale"])


def check_flags(rule, flags):
    for key in flags:
        if key in rule and type(rule[key]) is not bool:
            raise ValueError(f"{key}: expected true or false")
