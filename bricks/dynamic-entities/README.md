# @tangebricks/dynamic-entities

Create, list, read, update and delete for every entity a blueprint declares, interpreted at run time from the
declaration (`createEntityRoutes({ entities })`). Mounted at `/api/<entity>` behind the workspace guard: every query is
bound to the verified workspace, only declared fields are accepted, and every value is a bound parameter.

## In a workflow

The step **Create Entity Record** (`dynamic-entities.create_record`) stores the object on its input as a record of the entity
named in its `entity` setting. Use **Field map** before it to give the fields their names.

- The record is checked as in `POST /api/<entity>`: types, required fields, relations. Fields the entity does not declare
  are left out. A record that does not pass fails the step (`VALIDATION_ERROR`, with the field) and nothing is written; an
  entity that is not declared fails it with `UNKNOWN_ENTITY`.
- It belongs to the workspace of the run. A `workspace_id` or `id` on the input is left out.
- It is made once: the run and the step decide its `id`, so a step that is repeated finds the record it already made. A new
  run makes a new record, and so does a rerun of the step from the run history.
- A workspace that was deleted or suspended meanwhile gets no record: the step fails.
- **No person's permission is asked.** A run has no signed-in user, so whoever may change the app's workflows decides what is
  written, as with the wallet's debit step. Keep that in mind for a workflow that starts from data of people with fewer
  rights than `entities.create`.
- As with the route, no other workflow starts and no audit entry is written.

An app that runs workflows itself wires the step with `createEntityRecordExecutor({ entities })`.

## Permissions

Each write checks one permission with the sdk's `requirePermission` (story 3.4). The ids are stable and listed in the
catalog; across an app a permission is named `<brick>/<resource>.<action>`. Without rbac-policy the default roles
decide. With it, a custom role also passes only through an exact grant of that name (resource `<brick>/<resource>`,
action `<action>`), and only for a delegable permission: never for an owner-only one, nor one marked not delegable.

| Permission | What it allows | Default roles | Delegable |
| --- | --- | --- | --- |
| `dynamic-entities/entities.create` | Create a record of any declared entity | owner, admin, member | yes |
| `dynamic-entities/entities.update` | Update a record of any declared entity | owner, admin, member | yes |
| `dynamic-entities/entities.delete` | Delete a record of any declared entity | owner, admin, member | yes |
