# Bound memory when reading logs from S3

## Problem
When quell reads a window of log objects from S3 with several download workers, a worker's slot is freed as soon as its object finishes downloading, not when quell has finished processing it. When processing is slower than the network, downloads run ahead and every object in the window can end up held in memory at once. In a test with 40 objects and 4 workers, all 40 were in memory together.

## What we want
- At most `workers` objects are held at any time, counting objects being downloaded, downloaded and waiting, or being processed.
- Objects are still handed to the processing callback in the same order as today.
- When fetching stops early because of an error, it waits for any downloads still running so none outlives the call.

## Acceptance criteria
- A test with 40 objects and 4 workers, where processing is slower than downloading, never sees more than 4 objects held at once.
- Existing ordering and error behaviour stays the same.
