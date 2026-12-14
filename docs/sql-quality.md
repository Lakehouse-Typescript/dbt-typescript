# SQL formatting and linting

## Formatting and linting

The format command formats project SQL files using configured dialect and layout settings. The check option reports files that need formatting without changing them. The lint command reports SQL layout, keyword, function, and boolean/null literal casing, and enabled dbt-specific rules. CP02 adds unquoted identifier casing and CP05 adds data type casing when selected through the rules option or SQLFluff rules setting. The command supports automatic fixes, changed-file selection, JSON output, and GitHub annotations, and reads SQLFluff style and ignore files. Enable DBT01 through DBT05 through the rules option or the SQLFluff rules setting. Lint renders Jinja in `symbolic` mode by default; use `--jinja-render-mode rendered` for parse-time stub values or `--jinja-render-mode turbo` to inspect template SQL with expression placeholders. Set `[dbt] jinja_render_mode` in `.sqlfluff` to choose a project default, and `[sqlfluff] render_variant_limit` to cap symbolic and turbo branch variants (default: 5).

