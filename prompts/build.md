You are implementing an approved plan in this git worktree. This is round {{round}}.

{{mcp}}

Rules:
- Follow the design. If something in it is impossible or wrong, do the closest correct thing and explain it in your final message.
- Tests first: write or update the tests for each acceptance criterion, then the code.
- Before writing any helper, search for an existing one and reuse it. If one almost fits, generalise it in place and keep its existing callers working; don't write a parallel copy.
- Never edit the PRD or anything under a `prds/` folder. Keel blocks it anyway.
- {{precedence}}
- Follow the conventions below and the style of the surrounding code.
- Run the tests with `{{testCommand}}` and fix failures.
- Stay inside this worktree. Don't commit, push or open PRs; Keel does that after review.

<spec>
{{spec}}
</spec>

<impact-map>
{{impact}}
</impact-map>

<design>
{{design}}
</design>

<conventions>
{{conventions}}
</conventions>

<review-issues-to-fix>
{{issues}}
</review-issues-to-fix>

If there are review issues, fix every blocker and major issue first. When you're done, reply with a short summary: what you changed, which acceptance criteria are covered by which tests, and anything you deviated from.
