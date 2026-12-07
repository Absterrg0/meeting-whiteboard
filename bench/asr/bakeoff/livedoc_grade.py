"""
Grades a live-doc replay (livedoc.ts) in code, with no model: how much of a call's answer key
(keys/<id>.json) the doc holds at the end of the call.

  python -I livedoc_grade.py ~/bake/livedoc/runs/<run> [...]   (each run holds <call>/state.json)

Facts. A fact is in the doc when one item holds every evidence group of the fact (the same groups
and the same cross-script word matching as grade.py's transcript facts) in its title, detail,
reason, owner or due, or in its topic's title and question. `facts_doc` is looser: the groups
anywhere in the rendered doc.

Checks. The answer key's notes checks, read against the doc's items instead of the notes
(`kind` has nothing to match in a doc and is left out):
  action        an open or done action item whose title or detail matches `task`, with this
                owner, and a due date that names that day (grade.due_ok, or "today" and
                "tomorrow" said on the day of the call)
  decision      one item that is a live answer or current fact (not proposed, rejected or
                superseded) whose title, detail and reason match every regex in `all`
  no_decision   no accepted or tentative decision matches every regex in `all` (unless `unless`)
  declined      an item matching `task` whose text or history says `by` turned it down
  no_action     no open or done action item matches `task`
  notes_includes  the regex over the rendered doc
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import grade  # noqa: E402
import score  # noqa: E402

DECLINE = re.compile(r"declin|turned (it )?down|turn(s|ed)? down|refus|said no|can'?t take|won'?t take|not take|pass(ed)? on|instead of", re.I)


def rx(p: str, s: str) -> bool:
    return re.search(p, s or "", re.I) is not None


def item_text(it: dict, topics: dict) -> str:
    t = topics.get(it.get("topic") or "", {})
    return " ".join(x for x in [it["title"], it["detail"], it.get("reason") or "", it.get("owner") or "", it.get("due") or "", t.get("title", ""), t.get("question", "")] if x)


def history_text(it: dict) -> str:
    return " ".join(f"{h.get('from') or ''} {h.get('to') or ''} {h.get('reason') or ''}" for h in it.get("history") or [])


def due_ok(due, want: str, meeting_date: str) -> bool:
    """grade.due_ok, and also "today" or "tomorrow" said on the day of the call: the doc keeps a due
    date as it was said, where the notes resolve it to a calendar date."""
    import datetime

    d0 = datetime.date.fromisoformat(meeting_date)
    if due and re.search(r"\btoday\b", due, re.I) and want == d0.isoformat():
        return True
    if due and re.search(r"\btomorrow\b", due, re.I) and want == (d0 + datetime.timedelta(days=1)).isoformat():
        return True
    return grade.due_ok({"dueDate": None, "due": due}, want)


def grade_doc(key: dict, state: dict, markdown: str) -> dict:
    items = [state["items"][i] for i in state["order"]["items"]]
    topics = state["topics"]
    texts = [score.key(item_text(it, topics)).split() for it in items]
    doc_keys = score.key(markdown).split()
    facts, loose = [], []
    for f in key["facts"]:
        if any(all(grade.has(t, g) for g in f["evidence"]) for t in texts):
            facts.append(f["id"])
        if all(grade.has(doc_keys, g) for g in f["evidence"]):
            loose.append(f["id"])
    checks = []
    for c in key["notes"]:
        t = c["type"]
        if t == "kind":
            continue
        if t == "action":
            ok = any(
                it["kind"] == "action_item" and it["status"] in ("open", "done")
                and rx(c["task"], f"{it['title']} {it['detail']}")
                and ("owner" not in c or (it.get("owner") or "").strip().lower() == c["owner"].lower())
                and ("dueDate" not in c or due_ok(it.get("due"), c["dueDate"], key["date"]))
                for it in items
            )
        elif t == "decision":
            ok = any(
                it["status"] not in ("proposed", "rejected", "superseded")
                and all(rx(p, f"{it['title']} {it['detail']} {it.get('reason') or ''}") for p in c["all"])
                for it in items
            )
        elif t == "no_decision":
            ok = not any(
                it["kind"] == "decision" and it["status"] in ("accepted", "tentative")
                and all(rx(p, f"{it['title']} {it['detail']}") for p in c["all"])
                and not rx(c.get("unless", "$^"), f"{it['title']} {it['detail']}")
                for it in items
            )
        elif t == "declined":
            ok = any(
                rx(c["task"], f"{it['title']} {it['detail']}")
                and re.search(rf"\b{re.escape(c['by'])}\b[^.]*({DECLINE.pattern})|({DECLINE.pattern})[^.]*\b{re.escape(c['by'])}\b", f"{item_text(it, topics)} {history_text(it)}", re.I)
                for it in items
            )
        elif t == "no_action":
            ok = not any(it["kind"] == "action_item" and it["status"] in ("open", "done") and rx(c["task"], f"{it['title']} {it['detail']}") for it in items)
        elif t in ("notes_includes", "notes_excludes"):
            ok = rx(c["pattern"], markdown) == (t == "notes_includes")
        else:
            raise ValueError(t)
        checks.append({"id": c["id"], "ok": bool(ok)})
    return {
        "facts": len(facts), "facts_of": len(key["facts"]), "facts_doc": len(loose),
        "checks": sum(c["ok"] for c in checks), "checks_of": len(checks),
        "failed": [c["id"] for c in checks if not c["ok"]],
        "missing_facts": [f["id"] for f in key["facts"] if f["id"] not in facts],
        "items": len(items),
    }


def main() -> None:
    for run in sys.argv[1:]:
        for d in sorted(Path(run).expanduser().iterdir()):
            if not (d / "state.json").exists():
                continue
            key = json.loads((HERE / "keys" / f"{d.name}.json").read_text(encoding="utf-8"))
            state = json.loads((d / "state.json").read_text(encoding="utf-8"))
            md = (d / "design-doc.md").read_text(encoding="utf-8")
            g = grade_doc(key, state, md)
            (d / "grade.json").write_text(json.dumps(g, indent=1))
            print(json.dumps({"run": Path(run).name, "call": d.name, **g}))


if __name__ == "__main__":
    main()
