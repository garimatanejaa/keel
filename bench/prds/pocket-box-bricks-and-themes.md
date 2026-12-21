# Slower Bricks, and colour themes

## Problem
The Bricks game is too fast for most players, and every screen uses one fixed colour scheme.

## What we want
### Bricks
- The ball starts at 150 ms per step (today 75), speeds up by 1 ms per brick broken, down to 90 ms.
- The ball rests on the paddle for about a second before each serve.

### Colour themes
- Six themes: nokia (today's look), amber, ice, berry, paper, night.
- Press `c` on the stats screen to cycle through them; the theme applies everywhere at once.
- The choice is saved with the other settings. Older saves without a theme get nokia.
- The README lists the new setting.

## Acceptance criteria
- Tests cover the theme setting being saved and loaded, and old saves defaulting to nokia.
