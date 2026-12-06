Size this feature from its impact map. There is no estimation history yet, so ground every size in structure you can point to, not in a guess of hours.

{{mcp}}

<spec>
{{spec}}
</spec>

<impact-map>
{{impact}}
</impact-map>

For each service: a size (S, M or L), the structural reasons (files touched, call sites affected, new contracts, migrations, test effort) and the main risk. You may look at the code to count call sites.

Then:
- **Overall size** with one line of reasoning.
- **Risk flags**: migrations, contract changes other teams depend on, missing tests in touched code, anything irreversible.
- **Order of work**: which change has to land first and why (providers before consumers, schemas before code).

Markdown only, no preamble.
