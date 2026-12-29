# Changelog

## 2.0.0 — members act only as themselves, and 404s (issue #155)

### Breaking

- `POST /presence/heartbeat` and `POST /presence/rooms/:name/leave` act for the caller. A `userId` in the body that is
  not the caller needs the new `realtime-presence/rooms.manage` permission (owner and admin by default); without it the
  answer is 403. With it, naming a user who is not a member is 404 `USER_NOT_IN_WORKSPACE`, except that leaving still
  removes someone who is in the room, such as a former member or an API key.
- `GET /presence/users/:userId` is 404 `USER_NOT_IN_WORKSPACE` for a user who is not a member of the workspace. Before,
  it answered 200 and offline. This includes API keys: a key can join a room as itself, but it is not a member.
- `GET /presence/rooms/:name` and leaving a room are 404 `ROOM_NOT_FOUND` for a room nobody has joined. A room exists
  from its first heartbeat, and stays, empty, after everyone has left. Before, reading a room created it.
- A heartbeat without `userName` keeps the name already stored, instead of setting "Anonymous".
- The errors these routes answer have the shape `{ error: { code, message } }`. Before, `error` was a plain string. A leave request whose
  body is not valid JSON is 400 instead of leaving as the caller.
- `getRoomPresence` and `leaveRoom` return null for an unknown room.

`userName` is still what the client sends: treat it as a label and `user_id` as the identity.

## 1.0.0 — initial versioned release
