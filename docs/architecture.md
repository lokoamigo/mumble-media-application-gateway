# Technical plan and architecture

## Goals that decided the design

| Requirement | Decision |
|---|---|
| No bot, no extra account, stock Murmur | The service uses only Ice. It can read users, channels and ACLs and send a message to one session; it is no session itself. |
| Clients must find it without configuration | mumh5 puts a random number into `UserState.plugin_identity`. Murmur does not pass that field on to other users but shows it through Ice. The service answers that one session with a message from the server. |
| No admin credentials or faked identity | The answer carries a single-use ticket bound to the Mumble session and its number. Rights are worked out in the service from Mumble's data on every request. |
| Same position for everyone, late joiners included | One ffmpeg run per playing channel. Its RTP is copied to each listener, so joining means receiving the packets of now. |
| No transcoding or fetching per user | As above, for files. Radio stations play in each client, so this service sends nothing for them. |
| Plays until the channel is empty | The player belongs to the channel, not to a person or connection. It pauses 10 seconds after the last person left, listening or not; the wait covers a reconnect. |
| No file sharing unless wanted | `MEDIA_FILES` is off by default. Then the service takes no uploads, opens no media connections and only keeps queue, rights and time. |
| Media apart from voice | Media never enters Murmur. It has its own WebRTC connection, encoder settings (stereo, music) and volume. |
| Relay without a login | See [mumpeer.md](mumpeer.md). |

## Parts

```mermaid
flowchart TB
  murmur["Mumble server"]
  client["mumh5"]
  web["Web addresses"]
  subgraph gw["mumble-media-application-gateway"]
    mumble["mumble.ts<br/>users, channels, ACLs, every second"]
    server["server.ts<br/>HTTP and WebSocket"]
    service["service.ts<br/>clients, tickets, requests"]
    access["access.ts<br/>rights of a person in a channel"]
    room["room.ts<br/>one per channel: settings, library, listeners"]
    player["player.ts<br/>queue, position, revisions, reconnects"]
    store[("store.ts<br/>SQLite and files")]
    sources["sources/ and net/<br/>what an address is, guarded fetching"]
    media["media/<br/>ffmpeg, RTP, one WebRTC peer per listener"]
    relay["relay/<br/>pairs and links"]
  end
  mumpeer["mumpeer"]
  out["Listeners' WebRTC in mumh5"]

  murmur <-->|Ice| mumble
  client <-->|"HTTPS, WSS"| server
  mumble --> service
  server <--> service
  service --> access
  service --> room
  service --> relay
  room --> player
  room --> store
  room --> sources
  room --> media
  media --> relay
  sources --> web
  media -->|"direct, UDP"| out
  relay --> mumpeer --> out
```

- `sources/`: finds out what an address is (headers, playlist parsing, ffprobe for files), without trusting its extension.
- `net/`: every outgoing connection goes through `guard.ts`, which resolves the name, refuses private, loopback, link-local and other special ranges, and connects to exactly the address it checked. ffmpeg has no network access of its own choosing: it gets a loopback proxy with a password that applies the same check to each request, redirects and HLS segments included. It may only speak plain HTTP to that proxy, which does TLS itself (`secure.ts`), since the protocols ffmpeg needs for HTTPS would let a playlist connect past the proxy.
- `media/pipeline.ts`: ffmpeg writes Opus and VP8 (or H.264) as RTP to loopback. `RtpJoiner` keeps sequence numbers and timestamps continuous when a new run starts, so a title change or a seek needs no new connection.

## From the source to the listener

This is the way of files, with `MEDIA_FILES=on`. Fetching and encoding happen once per playing channel. Only the last step, copying finished packets, grows with the number of listeners.

```mermaid
flowchart LR
  upload[("Uploaded file")]
  url["Web address<br/>file, HLS"]
  guard{{"guard.ts<br/>public addresses only"}}
  ff["ffmpeg<br/>one per playing channel"]
  joiner["RtpJoiner<br/>continuous numbers and times"]
  pacer["Pacer<br/>spreads video bursts"]
  p1["Peer of listener 1"]
  p2["Peer of listener 2"]
  pn["Peer of listener n"]

  upload --> ff
  url --> guard
  guard -->|"loopback proxy"| ff
  ff -->|"RTP on loopback:<br/>Opus, VP8 or H.264"| joiner
  joiner -->|video| pacer
  joiner -->|audio| p1 & p2 & pn
  pacer --> p1 & p2 & pn
```

## Titles for add-ons, and radio

Some media can only be played by a player of their own in the client. For these titles the server knows no more than an add-on, a key and a name, all given by the client that adds them. It keeps the time (`media/clock.ts`), and the add-on in each client plays them. With files on, a listener's WebRTC connection stays open meanwhile, so that a queue can mix titles with files; without, there is none. A radio station is such a title too, for the player `radio` that every client has built in; only there the service names it, after one look at the address.

```mermaid
sequenceDiagram
  participant S as Service
  participant A as mumh5 A, with the add-on
  participant B as mumh5 B, with the add-on
  participant C as mumh5 C, without
  S->>A: channel: buffering, item.addon, position
  S->>B: the same
  S->>C: the same: shows title and time only
  A->>S: report: ready, duration
  Note over S: the clock starts with the first "ready",<br/>or after 5 seconds
  S->>A: channel: playing, position
  S->>B: the same
  B->>S: report: ready
  Note over A,B: each player follows the position by itself
```

## State and stale commands

Every channel has revisions: `playRev` (what plays, position, status), `queueRev`, `libraryRev`. A command that depends on what the person saw carries the revision it was made for, and an outdated one is refused with `stale` instead of, for example, skipping two titles because two people clicked Next. The service pushes the new state before it answers the command.

What a channel's player can be doing:

```mermaid
stateDiagram-v2
  [*] --> stopped: nothing played yet
  [*] --> paused: after a restart of the service
  stopped --> buffering: play, jump
  paused --> buffering: play, jump
  buffering --> playing: first packets, or an add-on is ready
  playing --> buffering: seek, next title, source broke off
  playing --> paused: pause, or channel empty for 10 s
  buffering --> paused: pause, or channel empty for 10 s
  playing --> stopped: stop, end of the queue
  buffering --> stopped: stop, or tries used up and nothing follows
  paused --> stopped: stop
```

A live source has no place to go back to, so it is `stopped` where others are `paused`.

## Persistence

`MEDIA_DATA_DIR` holds `media.db` (one document per channel, file and cover tables) and `files/`. It stores settings, rules, library, playlists, queue and the last position. After a restart a channel is paused where it was; live sources are stopped. Nothing starts by itself. When a channel is removed from Mumble, its data and files are deleted.

## Failure

- Service gone: the clients lose their WebSocket and remove the player. Voice and chat are separate connections and are not involved.
- Ice gone: the service cannot check rights any more, so it ends the media connections and waits.
- Source gone: a few reconnects with growing pauses, then the next title or a stop with a reason.
- Relay gone: `routes` tells the clients; those that allow it use the direct route.

## Phases of the work

1. Check the assumptions against the real programs: Ice from Node, visibility of the plugin identity, mumpeer pairs without a bot.
2. Service: sources, player, rights, storage, WebRTC, relay.
3. End-to-end test of the service with Murmur and mumpeer.
4. mumh5: signalling, player in the channel, video stage, channel settings, translations, end-to-end test with the real app.
5. Deployment and documentation.
