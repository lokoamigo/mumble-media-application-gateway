# Protocol, version 1

## Finding the service

```mermaid
sequenceDiagram
  participant C as mumh5
  participant M as Mumble server
  participant S as Service
  C->>M: UserState: plugin_identity = nonce
  S->>M: Ice: list of users, every second
  M-->>S: session and nonce
  S->>M: Ice: message to this session
  M->>C: text message without an actor: nonce, address, ticket
  C->>S: GET v1/capabilities
  S-->>C: service name, API versions
  C->>S: WebSocket: hello, ticket
  Note over S: ticket used once, session and nonce<br/>still the same in Mumble
  S-->>C: welcome, a channel for each visible player, ready
```

1. After login the client sends `UserState { session: <own>, plugin_identity: "mumh5-media:1:<nonce>" }`, the nonce being 32 random hex digits. Murmur does not send it to other users.
2. The service sees it through Ice and has the server send this session a text message without an actor:

   `mumh5-media-ticket:` + base64url of `{"v":[1],"n":"<nonce>","url":"https://media.example.com/media","ticket":"<43 characters>"}`

   `v` lists the versions the service speaks. The client takes it only when there is no actor, the nonce is its current one, it knows a version, and the address is `https` (or `http` on loopback). It never shows the message.
3. A ticket works once, for 60 seconds. A session gets at most 8 a minute. A client that lost its connection sets a new nonce, with growing pauses; without a service there is simply no answer.

While connected, the nonce must stay in place: it is what ties the connection to this Mumble session.

## HTTP

All paths may be below any prefix. Every origin may read them (CORS), since access depends on tickets and tokens, never on cookies.

| | |
|---|---|
| `GET v1/capabilities` | `{"service":"mumble-media-application-gateway","version","api":[1],"features":[…]}` |
| `GET health` | 200 when Mumble is reachable |
| `GET v1/art/<id>` | cover as JPEG |
| `PUT v1/channels/<id>/files?name=<name>` | upload; body is the file, `Authorization: Bearer <token of welcome>`; 201 with the library entry |

## WebSocket `v1/ws`

JSON text frames. First `{"t":"hello","v":1,"ticket":"…"}`, answered by `welcome {token, routes, uploadMb, version, features}`, one `channel` per visible player, then `ready`.

Pushed by the service:

| `t` | |
|---|---|
| `channel` | `state`: everything shown for a channel (below) |
| `gone` | `channel`: no player there any more, or not for this person |
| `ended` | `id`, `channel`, `reason`: the media connection was ended |
| `routes` | `routes`: subset of `relay`, `direct` |
| `bye` | `reason`: the service closes the connection |

Requests carry a number `n` and are answered with `{"t":"re","n","ok":true,"result"}` or `{"t":"re","n","ok":false,"error":"<code>"}`.

| Request | Fields | Right |
|---|---|---|
| `join` | `channel`, `routes` (in order), `video` → `{id, route, sdp, relay?: {host, tcp, fp, token}}`; without files `{id, route: null}`, see below | listen, in the channel |
| `answer` | `id`, `sdp` | |
| `view` | `video` | |
| `leave` | | |
| `play` `pause` `stop` `next` `previous` `jump` `seek` | `channel`, `rev` (= `playRev`), `item` / `position` | control |
| `repeat` `shuffle` | `channel`, `mode` / `on` | control |
| `queue.get` `queue.add` `queue.remove` `queue.move` `queue.clear` | `url`, `media` or `addon` with `titles`, `play`; `item`; `to`, `rev` (= `queueRev`) | listen to read, queue to change, source for a new `url` or `titles`, control for `play` |
| `library.get` `library.add` `library.edit` `library.remove` | `url`, `title` or `addon` with `titles`; `item`, `favorite` | listen to read, source to change |
| `playlist.create` `rename` `remove` `add` `take` `move` `load` | `playlist`, `name`, `fromQueue`, `media`, `item`, `to`, `rev` (= `libraryRev`), `replace`, `play` | queue |
| `settings.get` `settings.set` | `settings` | manage; the manage rule itself only with Mumble's Write |

New titles go to the end of the queue. With `play` they go in right behind the current one and start, and what was queued behind it follows them.

The service sends the changed state before the answer:

```mermaid
sequenceDiagram
  participant A as mumh5 A
  participant S as Service
  participant B as mumh5 B
  A->>S: next, rev 7
  B->>S: next, rev 7
  Note over S: checks rights, then the revision
  S-->>A: channel: next title, playRev 8
  S-->>A: ok
  S-->>B: error: stale
  S-->>B: channel: next title, playRev 8
  Note over A,B: one title was skipped, not two
```

### State of a channel

`id`, `rights {listen, control, queue, source, manage}` (of this person), `allow {audio, video, external, addons}`, `rev`, `playRev`, `queueRev`, `libraryRev`, `status` (`stopped`, `playing`, `paused`, `buffering`), `error`, `item {id, title, artist, kind, live, duration, art, addon}`, `position` (seconds, when sent), `seekable`, `repeat`, `shuffle`, `queueLength`, `listeners`, `viewers`.

The volume is each listener's own and never reaches the service. `volume` and `maxVolume` are still sent, always 100, for clients from when there was one for everyone.

`rights` are for showing the right buttons. The service checks each request again.

### Titles for add-ons

`features` has `addons` when the server takes titles that an add-on in the clients plays. `queue.add` and `library.add` take them instead of a `url`: `addon {id, name}` and `titles`, up to 200 of `{key, title, artist?, kind?, duration?, live?}`. `id` is a lowercase slug of up to 40 characters, `key` up to 200 printable ASCII characters without spaces that mean something to the add-on only, `kind` is `video` unless it is `audio`.

`item.addon {id, name, key}` marks such a title: the server sends no sound or picture for it, only state and position, and clients that `join`ed play it with that add-on at that position. A client without the add-on shows the title and the add-on's name. While listening, a client sends `report {item, ready?, duration?, live?, failed?}`:

- `ready`: its player stands at the position. Sent while `status` is `buffering`, and once when it gets there later. The clock starts with the first of these, or after 5 seconds (`status` is `buffering` until then).
- `duration` in seconds, `live` for a broadcast: the server does not know either. Once most listeners have answered the median counts; until then a length that was given with the title stays, and otherwise the longest answer counts and can only make the title longer. `live` replaces a known length only when most say so.
- `failed`: the player cannot play the title. When most listeners say so and none is ready, the title is skipped with `not-playable`. A client without the add-on sends nothing.

What someone reported no longer counts once they stopped listening.

A title without a known length that is not live is skipped with `not-playable` when nobody has been `ready` for a minute; otherwise it would stay for ever.

### Radio

A station is a title of the same kind, with the add-on `radio` that every client has built in; its `key` is the address. Only the service makes such titles: `queue.add` with a `url` looks at the address once, and `titles` for `radio` are refused. A client plays the address itself and sends `report` like for any other.

### Files

`features` has `files` when the service sends media itself (`MEDIA_FILES=on`). Without it there are no `routes`, `uploadMb` is 0, uploads and addresses of files are refused with `files-off`, and `join` takes any `routes`, answers `route: null` and opens no media connection: the client is counted as a listener at once. There is no `answer` then; everything else is the same.

### Error codes

`denied`, `disabled`, `not-in-channel`, `stale`, `too-fast`, `gone`, `empty`, `no-next`, `no-previous`, `not-seekable`, `bad-url`, `blocked-address`, `unreachable`, `unsupported`, `external-off`, `audio-off`, `video-off`, `addons-off`, `files-off`, `not-playable`, `not-allowed`, `queue-full`, `library-full`, `too-large`, `storage-full`, `server-busy`, `channel-full`, `no-route`, `no-certificate`, `relay-failed`, `connection-lost`, `relay-closed`, `source-failed`, `bad-rule`, `mumble-down`, `bad-request`, `unknown-request`. Clients treat unknown codes as a plain failure.

## Media

The service offers, the client answers without trickling. Opus in stereo (ask for it with `stereo=1` in the answer) and VP8 or H.264. Over the relay the listener is the low side of the pair and the service the high side, `192.0.2.2:40000` on lane 0, as in mumh5's screen shares.

The position shown is the last `position` plus the time since it arrived, while `status` is `playing`.
