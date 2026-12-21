# kruit-tools

Remote MCP server (Streamable HTTP, stateless, JSON responses) with the recruiting agent's grading and helper tools:

- `judge_requirements`: one profile against every requirement: `strong`, `partial`, `silent` or `opposite`, with a confidence and a verbatim passage. Passages that are not in the profile are blanked.
- `language_check`: 1 to 6 profiles against one language requirement. Rows that could not be judged are left out.
- `flag_missing_company_info`: emails the team once per role and set of missing items, and returns `{ "told": true|false }`. It never throws.

`POST /mcp` requires `Authorization: Bearer $MCP_BEARER_TOKEN`. `GET /health` is open.

Claude (Sonnet, structured output) runs at most 4 calls at a time. Each call has a 40 s limit and one retry on 429, 5xx or network errors. A timeout, a model error or an unparseable answer returns an `isError` result. The logs record the tool, duration, outcome and tokens, and never the profile text.

```sh
cd infra/kruit-tools
uv run --with-requirements requirements.txt --with pytest pytest -q   # offline, stand-in Claude
modal deploy -e test deploy.py
```

Secrets: `wekruit-recruiting-test-config` (`ANTHROPIC_API_KEY`, `SMTP_URL`, `EMAIL_FROM`) and `kruit-tools` (`MCP_BEARER_TOKEN`, `FLAG_EMAIL_TO`). Flags are kept on the `kruit-tools-flags` Volume.
