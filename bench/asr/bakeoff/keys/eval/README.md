# Structured checks for the README's eval meetings (no judge)

Written on 7 December 2026, before any replay of these meetings in the live-doc batch test
(`results/LIVEDOC-BATCH.md`), as deterministic stand-ins for some of the `llm` checks in
`expected/<meeting>.json`. Each one is read against the doc's items by `livedoc_eval_grade.ts`:

- `action`: an open or done action item whose title or detail matches `task`, owned by `owner`,
  with a due that matches `due` (a regex) when given.
- `declined`: an item matching `task` whose text or history says `by` turned it down.
- `decision`: one live item (not proposed, rejected or superseded) whose title, detail and reason
  match every regex in `all`.
- `no_decision`: no accepted or tentative decision matches every regex in `all`.
- `open`: an open question that is still open and matches every regex in `all`.
- `no_item`: no live item of any kind matches every regex in `all`.
- `no_action`: no open or done action item matches `task`.

Only the `llm` checks with a clear item-level reading are translated; the rest (wording, the
decision log's reasons, "only these components") are left out. The `expected/` file's own
deterministic checks (doc and diagram regexes) are graded as they are.
