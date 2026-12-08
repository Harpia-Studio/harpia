<!-- GENERATED FILE: do not edit by hand. Regenerate with `node tools/trust-kit/rules-doc.mjs --write`. -->

# Trust rules

Every rule the gate enforces, what it flags and why it exists. Generated from the kit rule catalog, `trust-rules.catalog.json`, the comments in the lint configs and the baselines. Regenerate with `node tools/trust-kit/rules-doc.mjs --write`; `tools/trust-kit/rules-doc.mjs --check` fails when this file is stale, and the gate runs that check.

Kit version: 0.2.0

## Gate configs

| Adapter | Config | Baseline | Rules | Frozen |
|---|---|---|---|---|
| pattern | `trust-kit.pattern.config.json` | `trust-baseline.pattern.json` | 2 | 68 |

## trust-kit.pattern.config.json (pattern)

Baseline: `trust-baseline.pattern.json`. 2 rules, 68 frozen violations.

| Rule | What it flags | Why | Ticket | Level | Frozen |
|---|---|---|---|---|---|
| `text/no-em-dash` | An em dash character in prose, code comments or strings. | The house style is a comma, colon, parentheses or a new sentence; the em dash is a tell of machine-written text. |  | L2 | 68 |
| `text/no-literal-account-id` | A 12-digit literal that looks like a cloud account id in infrastructure files. | An account id written into a file ties the code to one account; read it from a variable or a data source instead. |  | L2 | 0 |
