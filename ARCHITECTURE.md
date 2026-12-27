# Architecture
HTTP API (server.js) -> state machine (orders.js) -> in-process queue -> worker (dispatch.js) -> SSE.

## No double assignment
Node runs JavaScript on one thread. `accept()` checks offer, order, rider capacity and writes the assignment with no `await`, so requests cannot interleave. An order gets one open offer at a time, and pending offers count toward capacity.

## Late accept
`accept()` expires old offers first, so a late call gets 409 OFFER_EXPIRED and the order goes to the next rider.

## Location writes
A ping is O(1): update the rider and move it between ~1.1 km grid cells. Search scans only nearby cells. Silent 60 s means offline.

## Scaling (not built)
Redis GEO for locations, a Redis/BullMQ queue, a Lua script or Postgres row lock for accept, pub/sub for SSE across instances.

## Known shortcuts
`active()` and `pending()` scan all orders and offers; index by rider at larger volume. No batching or surge logic.
