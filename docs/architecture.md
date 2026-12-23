# Technical plan and architecture

## Goals that decided the design

| Requirement | Decision |
|---|---|
| No bot, no extra account, stock Murmur | The service uses only Ice. It can read users, channels and ACLs and send a message to one session; it is no session itself. |
| Clients must find it without configuration | mumh5 puts a random number into `UserState.plugin_identity`. Murmur does not pass that field on to other users but shows it through Ice. The service answers that one session with a message from the server. |
| No admin credentials or faked identity | The answer carries a single-use ticket bound to the Mumble session and its number. Rights are worked out in the service from Mumble's data on every request. |
| Same position for everyone, late joiners included | One ffmpeg run per playing channel. Its RTP is copied to each listener, so joining means receiving the packets of now. |
| No transcoding or fetching per user | As above. A radio station is fetched once, however many listen. |
| Plays until the channel is empty | The player belongs to the channel, not to a person or connection. It pauses 10 seconds after the last person left, listening or not; the wait covers a reconnect. |
| Media apart from voice | Media never enters Murmur. It has its own WebRTC connection, encoder settings (stereo, music) and volume. |
| Relay without a login | See [mumpeer.md](mumpeer.md). |

## Parts

```
Murmur ──Ice── mumble.ts        users, channels, ACLs, tickets (polled every second)
                  │
mumh5 ──HTTPS/WSS─ server.ts ── service.ts ── access.ts   rights of a person in a channel
                                    │
                                 room.ts    one per enabled channel: settings, library, listeners
                                    ├─ player.ts     queue, position, revisions, reconnects
                                    ├─ store.ts      SQLite and uploaded files
                                    └─ media/        ffmpeg → RTP → pacer → one WebRTC peer per listener
                                          │                                │
                              sources/ + net/ (guarded fetching)     relay/ (mumpeer) or direct UDP
```

- `sources/`: finds out what an address is (ffprobe, playlist parsing, ICY), without trusting its extension.
- `net/`: every outgoing connection goes through `guard.ts`, which resolves the name, refuses private, loopback, link-local and other special ranges, and connects to exactly the address it checked. ffmpeg has no network access of its own choosing: it gets a loopback proxy with a password that applies the same check to each request, redirects and HLS segments included.
- `media/pipeline.ts`: ffmpeg writes Opus and VP8 (or H.264) as RTP to loopback. `RtpJoiner` keeps sequence numbers and timestamps continuous when a new run starts, so a title change or a seek needs no new connection.

## YouTube

YouTube hands its media only to its own players, and fetching it on the server would need someone's account cookies. So for these titles the server keeps the time (`media/clock.ts`) and each client plays them in YouTube's embedded player. A listener's WebRTC connection stays open meanwhile: rights, listener counts and a queue that mixes titles with files work as for everything else. Names come from YouTube's public oEmbed and feed addresses, through the same guard as all other requests.

## State and stale commands

Every channel has revisions: `playRev` (what plays, position, status), `queueRev`, `libraryRev`. A command that depends on what the person saw carries the revision it was made for, and an outdated one is refused with `stale` instead of, for example, skipping two titles because two people clicked Next. The service pushes the new state before it answers the command.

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
