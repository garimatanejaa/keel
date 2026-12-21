## Stage: Understand (PRD). Your role: PRD writer

The screens above are the design of a feature, and nobody has written its PRD. Write it, for the person who made the design to check and for the engineer who will build it.

{{mcp}}

Look at the code first. Does this screen exist already, so this changes it, or is it new? Which existing components, styles and data does it match? Name what you find with its path.

A design shows what people see. It rarely says why, where the data comes from or what happens next. Keep the two apart:
- What the screens show, take literally: the exact text, the order, the components, the sizes and colours.
- What they don't show, don't invent. List it under "Not in the design", so it gets asked about.

Write the PRD in markdown with exactly these sections:

# <Feature title>
## What changes
Two or three sentences: what people can do that they couldn't before. If the design doesn't say why, say so.
## Screens
For each screen: what's on it from top to bottom, with its exact text, and which existing component or style of this codebase each part matches, if any.
## What people can do
Each control and what it does. Mark anything the design doesn't show with "(assumed)".
## Not in the design
What an engineer would have to guess: loading, empty and error states, validation, long text, small and large screens, keyboard and screen-reader use, dark mode if the app has one, where the data comes from. Leave out anything the code already answers.
## Non-goals

Answer with the PRD only, no preamble.
