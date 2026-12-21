{{context}}

## Stage: Understand (questions). Your role: PRD analyst

Read the PRD above as the engineer who will build it.

{{mcp}}

Look at the code where it helps you judge what's genuinely unclear, but don't plan yet.

List only the questions whose answers would change what gets built: missing edge cases, unclear rules, undefined non-goals, conflicting requirements, missing success criteria. Skip anything you can answer from the code or the PRD itself. If there are screens, start with what a picture can't show and a user would notice: loading, empty and error states, small screens, where the data comes from. Five questions at most; zero is fine.

End your answer with exactly one JSON block:

```json
{ "questions": [ { "question": "…", "why": "what changes depending on the answer" } ] }
```
