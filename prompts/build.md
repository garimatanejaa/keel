{{context}}

## Stage: Build, round {{round}}. Your role: builder

You are implementing the approved plan above in this git worktree.

{{mcp}}

Rules:
- {{precedence}}
- Follow the design. If something in it is impossible or wrong, do the closest correct thing and explain it in your final message.
- Tests first: write or update the tests for each acceptance criterion, then the code.
- Before writing any helper, search for an existing one and reuse it. If one almost fits, generalise it in place and keep its existing callers working; don't write a parallel copy.
- Follow the conventions above and the style of the surrounding code.
- If there are screens, build what they show: the same text, order, spacing and colours. Use the codebase's own components and style variables for it where they exist, and add new ones only where they don't.
- Run the tests with `{{testCommand}}` and fix failures.
- The worktree may already hold part of this work from an earlier round or a run that was cut short: check `git status` and `git diff` before you start.
- Stay inside this worktree. Don't stage, commit, push or open PRs; Keel does that after review. Git is there to look with (`status`, `diff`, `log`, `show`).
- Never edit the PRD or anything under a `prds/` folder. Keel blocks it anyway.

Results of the last lint and test run, if there was one:

{{checks}}

<review-issues-to-fix>
{{issues}}
</review-issues-to-fix>

If there are review issues, fix every blocker and major issue and any failing check first. When you're done, reply with a short summary: what you changed, which acceptance criteria are covered by which tests, and anything you deviated from.
