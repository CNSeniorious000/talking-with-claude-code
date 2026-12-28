# Delivery and recovery

- For an explicit retry, supply `--message-id <uuid>` on the first channel send and reuse it with identical text. Concurrent retries share one job; changed content fails with `idempotency_conflict`. Never generate a new ID merely because a wait timed out.
- `reused: true` returns the existing submission, not a new delivery attempt. Its original `sentAt` is retained when known. Reusing the ID of an expired message does not redeliver it.
- Use `channels` to recover retained handles for the current temporary directory and Claude config. It reports target, name, address, expiry and lifecycle status without reading messages or connecting to sockets; it excludes one-reply requests.
- Call `wait` before reporting an expired channel; use its lifecycle result, not a comparison between the conversation date and UTC timestamps. Cached replies remain readable after expiry.
- Drain cached events before handling terminal status. A queue holds at most 256 events or 16 MiB; overflow terminates with `queue_full`. A full outgoing journal rejects new sends with `outgoing_full`. Drain and close it before opening another channel. A restarted target also requires a newly verified channel.
- Legacy channels use numeric cursors and reply-only queues. Open a new channel for delivery receipts, status queries and idempotent retries.
