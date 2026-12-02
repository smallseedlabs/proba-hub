# User access (roles in the database)

Sign-in allow-list and roles live in the `user_access` table, not in env, after first boot.

| `user_access.role` | Hub / web role | Meaning |
|---|---|---|
| `operator` | `operator` | Full / controlled UI, admin of access |
| `managed` | `instant_managed` | One-click (Proba Managed) only. The API rejects `approve_plan` (Full / controlled). |
| `byo` | `instant_byo` | "Your Accounts" — the user connects their own ad accounts |

`allowed = false` refuses sign-in (and subsequent authenticated requests) even if a `users` row exists.

## First boot

If the table is empty, Hub seeds it once from `HUB_ALLOWED_EMAILS`, `HUB_OPERATOR_EMAILS` and `HUB_MANAGED_EMAILS` (operator wins, then managed, then allowed-only as `byo`). After that, changing those env vars has no effect.

## Change a role (SQL)

```sql
INSERT INTO user_access (email, role, allowed)
VALUES ('person@example.com', 'managed', true)
ON CONFLICT (email) DO UPDATE
  SET role = EXCLUDED.role,
      allowed = EXCLUDED.allowed,
      updated_at = now(),
      updated_by = 'sql';
```

`role` must be `operator`, `managed` or `byo`.

## Operator HTTP API

- `GET /v1/admin/access` — list rows (operator session required)
- `PUT /v1/admin/access` — `{ "email", "role", "allowed" }` upsert (operator session required)
