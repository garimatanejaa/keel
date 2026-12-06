Work out exactly which code this feature touches. This impact map is checked against the real diff later, so precision matters as much as coverage.

{{mcp}}

<spec>
{{spec}}
</spec>

How to work:
1. For each user story, find where it enters the code: routes, handlers, consumers, UI screens, jobs.
2. Follow callers and callees from there. Note shared libraries, schemas, events and config that sit between services.
3. Before listing a new helper, search for an existing one that could be reused, and list the existing one instead.
4. Include test files that must change or be added.
5. Only list a file if you have looked at it or at a file that clearly points to it. Cite what you saw.

Write the impact map in markdown, grouped by service (or top-level folder), each change with its file, the symbol, what changes and the evidence (a file:line or the reference you followed). Then list contracts (APIs, events, schemas) that change, migrations, and risks.

End with exactly one JSON block in this shape. File paths are relative to the repo root.

```json
{
  "summary": "one sentence",
  "services": [
    { "name": "cart-service", "changes": [
      { "file": "services/cart/src/CartController.ts", "kind": "modify", "symbol": "saveCart", "reason": "new endpoint", "evidence": "routes.ts:42 registers CartController" }
    ] }
  ],
  "contracts": [ { "name": "CartSaved", "kind": "event", "change": "new" } ],
  "migrations": [],
  "risks": []
}
```
