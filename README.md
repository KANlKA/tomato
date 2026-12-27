# Tomato Live
Order dispatch and live tracking backend. Node 20+, no dependencies.

    EVAL_MODE=true npm start     # docs at /docs
    npm test
    npm run sim

## Env
`EVAL_MODE=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `JWT_SECRET`, `ADMIN_PASSWORD` (login admin@tomato.local), optional `GROQ_API_KEY` (free plan) (without it, support answers use a template).

## Tracking (SSE)
`GET /api/orders/:id/track` with a Bearer header or `?token=`. Events: snapshot, status, payment, assigned, location.

## Limits
State is in memory: a restart clears it, and it must run as one instance.
