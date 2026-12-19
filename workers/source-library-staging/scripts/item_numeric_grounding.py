"""R-8.5 numeric grounding for text-only questions.

A dose, percentage or pressure in an authored question passes without a
page-image check only when it is grounded:

1. The same number with the same unit appears in a cited passage. The indexed
   text is the PDF text the citation points to.
2. It is a case value written in the stem (a vital sign, a barometric
   pressure, a monitored percentage), or in the counterfactual's replacement
   case. Doses are never accepted this way: a drug dose must come from a
   passage or from a checked calculation.
3. It is the result of the question's declared calculation, recomputed here.
   Every operand must itself appear in the stem or a cited passage, so the
   author cannot assert a result the arithmetic does not give.
4. It is a wrong answer. A number written into a distractor is the error the
   choice tests, not a claimed fact; the option evidence review must still
   show from a passage that the choice is wrong.

Anything else is listed back to the author by value, so a revision knows
exactly which number needs a source.
"""
import math
import operator
import re

DOSE = r"(?:mcg|mg|mL|IU|units?)(?:/kg|/mL)?"
PRESSURE = r"cm\s*H[2₂]O|mm\s*Hg"
NUMBER = re.compile(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(%|" + DOSE + r"\b|(?:" + PRESSURE + r")\b)", re.I)
EQUATION = re.compile(r"\b(?:divided by|multiplied by)\b|\bcalculated\s+(?:as|from|by)\b|"
                      r"\b(?:calculate\w*|formula|equation)\b.{0,180}[=/÷×]", re.I)
OPERATIONS = {"add": operator.add, "subtract": operator.sub,
              "multiply": operator.mul, "divide": operator.truediv}
MAX_DEPTH = 4


def _unit(raw):
    unit = re.sub(r"\s+", "", raw).casefold().replace("₂", "2")
    if unit in ("unit", "units"):
        return "units"
    return unit


def mentions(text):
    """(value, unit) pairs for every dose, percentage or pressure in text."""
    if not isinstance(text, str):
        return set()
    return {(float(m[1]), _unit(m[2])) for m in NUMBER.finditer(text)}


def _plain_numbers(text):
    return {float(n) for n in re.findall(r"(?<![\d.])\d+(?:\.\d+)?", text or "")}


def _evaluate(node, allowed, depth=0):
    """Recompute a nested {operation, operands} tree; operands must be allowed."""
    if depth > MAX_DEPTH:
        raise ValueError("Calculation is nested too deeply")
    if type(node) in (int, float):
        if not math.isfinite(node) or float(node) not in allowed:
            raise ValueError(f"Operand {node:g} is not in the stem or a cited passage")
        return float(node)
    if not isinstance(node, dict) or set(node) != {"operation", "operands"}:
        raise ValueError("Each calculation step needs operation and operands")
    op = OPERATIONS.get(node["operation"])
    operands = node["operands"]
    if op is None or not isinstance(operands, list) or len(operands) != 2:
        raise ValueError("Supported steps are add, subtract, multiply and divide with two operands")
    result = op(_evaluate(operands[0], allowed, depth + 1), _evaluate(operands[1], allowed, depth + 1))
    if not math.isfinite(result):
        raise ValueError("Calculation is not finite")
    return result


def calculated_value(item, source_texts):
    """The verified (value, unit) of the declared calculation, or (None, reason)."""
    spec = item.get("calculation")
    if spec is None:
        return None, None
    if not isinstance(spec, dict) or not {"steps", "unit", "tolerance"} <= set(spec):
        return None, "Calculation needs steps, unit and tolerance"
    tolerance = spec["tolerance"]
    if type(tolerance) not in (int, float) or not 0 <= tolerance <= 5:
        return None, "Calculation tolerance must be between 0 and 5"
    allowed = _plain_numbers(item.get("stem", ""))
    for text in source_texts:
        allowed |= _plain_numbers(text)
    try:
        result = _evaluate(spec["steps"], allowed)
    except (ValueError, ZeroDivisionError, OverflowError, TypeError) as exc:
        return None, str(exc)
    unit = _unit(spec["unit"]) if isinstance(spec["unit"], str) else None
    keyed = {o.get("id") for o in item.get("options", []) if isinstance(o, dict)} & set(item.get("key") or [])
    shown = set()
    for option in item.get("options", []):
        if isinstance(option, dict) and option.get("id") in keyed:
            shown |= mentions(option.get("text"))
    match = [v for v, u in shown if u == unit and abs(v - result) <= tolerance + 1e-9]
    if not match:
        return None, f"Keyed answer does not show the calculated {result:g} {spec['unit']}"
    return (match[0], unit), None


def issues(item, source_texts=()):
    """R-8.5 issues for ungrounded numbers; empty when every number is grounded."""
    if item.get("numbers_verified_against_page_image") is True:
        return []
    import json
    options = item.get("options") if isinstance(item.get("options"), list) else []
    authored = json.dumps([item.get("stem", ""), options, item.get("concept_card", {}),
                           item.get("rationale", {})], ensure_ascii=False)
    found = mentions(authored)
    calc, calc_problem = calculated_value(item, source_texts)
    out = []
    if found:
        sourced = set()
        for text in source_texts:
            sourced |= mentions(text)
        from item_board_quality_v2 import canonical_counterfactual
        proposal = canonical_counterfactual((item.get("concept_card") or {}).get("counterfactual")) or {}
        case_text = str(item.get("stem", "")) + " " + str(proposal.get("to_text", ""))
        case_values = {(v, u) for v, u in mentions(case_text) if u in ("%", "mmhg", "cmh2o")}
        key = set(item.get("key") or [])
        wrong_answers = set()
        for option in options:
            if isinstance(option, dict) and option.get("id") not in key:
                wrong_answers |= mentions(option.get("text"))
        derived = set()
        if calc is not None:
            derived.add(calc)
            # The same result may be restated in the rationale with its operands.
            derived |= {(v, u) for v, u in found if u == calc[1] and abs(v - calc[0]) <= item["calculation"]["tolerance"] + 1e-9}
        loose = sorted(found - sourced - case_values - derived - wrong_answers)
        if loose:
            shown = ", ".join(f"{v:g} {u}" for v, u in loose[:8])
            message = ("Numbers need a source: " + shown + ". Use a value from a cited passage, a case value "
                       "in the stem, or a declared calculation whose operands come from the stem or a passage")
            if calc_problem:
                message += f" (calculation not accepted: {calc_problem})"
            out.append({"rule_id": "R-8.5", "field": "content", "message": message, "ungrounded": shown})
    if EQUATION.search(authored) and calc is None:
        out.append({"rule_id": "R-8.5", "field": "content",
                    "message": "An authored equation needs a declared calculation that recomputes from the stem and cited passages"
                               + (f" ({calc_problem})" if calc_problem else "")})
    return out
