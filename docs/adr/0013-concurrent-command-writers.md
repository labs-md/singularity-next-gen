# 0013. Let command writers share a space

A space has one service process. A local CLI may submit a command while that service is running.

Use SQLite's write lock for each command. Contending writers wait between a bounded number of attempts. Readers use WAL snapshots during the wait. Checking receipts and deciding under the lock keeps retries safe and gives each new decision a fresh time.

A busy space can refuse a command with `space_busy`. Callers may retry with the same id. This needs no service shutdown or separate process lock for command intake.
