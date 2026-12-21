# Strip thread IDs before grouping log lines

## Problem
Before grouping lines into patterns, quell strips a prefix: the timestamp, a process ID and the level. A thread ID after the level, as in `INFO [12] Fetching user 7`, stays in. The grouping routes each line on its first two tokens, so the thread ID uses one of them and different messages from the same place merge: 300 distinct messages gave 108 patterns.

## What we want
- After a timestamp or level, a separator (`-`) or a bracketed token containing a number (`[12]`, `[worker-3]`, `[http-nio-8080-exec-1]`) is also stripped.
- A bare number after the level still starts the message.
- A bracketed word such as `[payments]` is kept, since it may be what tells two messages apart.

## Acceptance criteria
- The 300-message example gives about 239 patterns, matching the count with thread IDs removed by hand.
- Spring Boot, log4j and JSON samples give the same patterns as before.
