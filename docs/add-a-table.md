# Add a table

An app made by [`npm create @tangebricks`](quick-start.md) keeps its tables in `src/entities.json`. Each table gets its
own routes under `/api/<name>`, the same five MCP tools an agent sees for every table (list, create, get, update,
delete), and the workspace guard: a row belongs to the workspace it was made in, and no other workspace can read it.

## With one command

Run it in the app's folder:

```sh
npm run add-entity notes title:text! done:boolean
npm run dev
```

`npm run add-entity <name> [field ...]` checks everything first and writes nothing if anything is wrong. Then it:

1. adds the table to `src/entities.json`;
2. writes `migrations/<next number>_entity__<name>.sql`, which creates it;
3. lists that migration, with its sha256, in `MIGRATIONS` in `src/index.ts`, so `/readyz` waits until it has run;
4. adds its routes and schemas to `openapi.json`;
5. writes the types of the [typed client](typed-client.md) again, in `client/api.types.ts`;
6. adds its privacy rule to `src/privacy.generated.ts` (its rows are exported with their workspace and deleted with it).

`npm run dev` applies the migration to the local database; `npm run deploy` applies it to the deployed one. Commit the
changed files and the new migration together.

A field is `<name>:<type>`, with `!` at the end when it is required. Some types take an argument after a second colon:

| Field | Stored as |
|---|---|
| `title:text` or `title:text:200` | text, at most 500 characters (or the number given) |
| `body:longtext` or `body:longtext:50000` | long text, at most 20,000 characters (or the number given, up to 100,000) |
| `count:number` | whole number |
| `done:boolean` | true or false |
| `due:date` | a date, `YYYY-MM-DD` |
| `status:enum:open,closed` | one of the listed values |
| `project_id:relation:projects` | the id of a row of another table in the same workspace |
| `price:money:INR,USD` | an amount in minor units and one of the listed currencies |

With no field, the table gets one required `title:text`. The table name and the field names use lower-case letters,
digits and `_`, start with a letter, and are at most 40 characters. If your shell treats `!` specially, quote the field
(`'title:text!'`).

The command refuses, and changes no file, when:

- the app already has a table by that name (running it twice for the same name is safe);
- a brick uses the name for its routes (`wallet`, `workspaces`, `audit` and the rest), it is `healthz` or `readyz`, or
  one of the table's operations would take the name of another route's (`api_keys` would give a second `list_api_keys`);
- a name or a field is not allowed (an unknown type, a field named `id`, a relation to a table the app does not have).

It adds tables only. To change a table that exists (a new column, say), write a migration of your own, list it in
`MIGRATIONS` as below, and update `src/entities.json` and `openapi.json` to match, then run `npm run client`. `/readyz`
answers 503 while a table lacks a column that `src/entities.json` names.

## By hand

The same steps, for an app made before the command existed or one whose files you have changed:

- [ ] Add the table to `src/entities.json`: `{"name": "notes", "workspaceScoped": true, "fields": [{"name": "title", "type": "text", "required": true}]}`.
      The name must not be one a brick's routes use (`/api/<name>` would then fall under that brick).
- [ ] Write `migrations/<NNNN>_entity__notes.sql`, numbered after the last file in `migrations/`. It creates
      `ent_notes` with `id TEXT PRIMARY KEY`, `workspace_id TEXT NOT NULL`, one column per field,
      `created_at` and `updated_at` (`TEXT NOT NULL DEFAULT (datetime('now'))`), and an index on
      `(workspace_id, created_at)`. Copy an existing `*_entity__*.sql` file as the pattern.
- [ ] Add `{"name": "<NNNN>_entity__notes.sql", "sha256": "<sha256 of the file's bytes>"}` to `MIGRATIONS` in
      `src/index.ts` (`sha256sum migrations/<file>` on Linux, `shasum -a 256` on macOS,
      `Get-FileHash -Algorithm SHA256` in PowerShell, lower-cased). Until it is there, `/readyz` does not know the
      migration; once it is, `/readyz` answers 503 until the migration has run.
- [ ] Add the table's paths (`/api/notes` and `/api/notes/{id}`) and schemas (`Notes`, `NotesCreate`, `NotesUpdate`) to
      `openapi.json`, following an existing table's, then run `npm run client`.
- [ ] Add `{"table": "ent_notes", "subject": "workspace", "erase": "delete", "export": true}` to `PRIVACY_TABLES` in
      `src/privacy.generated.ts`.
- [ ] Nothing else: the routes, the workspace guard, the API-key identity on its paths and the MCP tools follow
      `src/entities.json` when the app starts.
- [ ] `npm run dev`, then check `/readyz` answers 200 and `GET /api/notes` answers 401 without a credential.
