# mumble-media-application-gateway

A shared media player for the channels of a stock [Mumble](https://www.mumble.info/) server, shown and controlled in [mumh5](https://github.com/licentiapoetica/mumh5). The service keeps queue, rights and time for everyone, and it plays until the last person has left the channel.

As it comes, it sends no media itself: internet radio and titles for add-ons play in each client, which the service keeps together. With `MEDIA_FILES=on` it also takes files, links and uploads, decodes them once per channel and sends everyone the same sound and picture.

There is no bot: the service runs beside Murmur and talks to it only through its Ice interface. It never logs in, so it takes no user slot and no one sees it in a channel. The Mumble server stays unmodified, and other Mumble clients notice nothing.

```mermaid
flowchart LR
  clients["mumh5"]
  subgraph host["Host of the Mumble server"]
    murmur["Mumble server<br/>unmodified"]
    gw["mumble-media-<br/>application-gateway"]
    relay["mumpeer<br/>optional"]
  end
  net["Files and video<br/>on the web"]
  station["Radio stations"]

  clients <-->|"voice and chat, as always"| murmur
  clients <-->|"state and commands;<br/>sound and picture, direct"| gw
  clients <-->|"sound and picture, relayed"| relay
  murmur <-->|"Ice: people,<br/>channels, rights"| gw
  relay <--> gw
  gw -->|fetches once| net
  clients -->|"radio, each on their own"| station
```

Sound and picture from the service, and so the relay, only take part with files on.

More drawings are in the [architecture](docs/architecture.md), the [protocol](docs/protocol.md), [mumpeer](docs/mumpeer.md) and [deployment](docs/deployment.md) pages.

- **Radio**: Icecast, SHOUTcast, live HLS, and M3U and PLS lists of stations; played by each client
- **Add-ons in the client**: titles that an add-on of mumh5 plays, in the same queue; the service keeps the time for all of them and never touches the media
- **Per channel**: queue, library, favorites, playlists, repeat, shuffle, volume limit, and who may listen, control, queue, add sources and manage, by Mumble group or permission

With `MEDIA_FILES=on` also:

- **Audio**: MP3, AAC, M4A, Ogg, Opus, FLAC, WAV; direct HTTP(S) addresses and uploads
- **Video**: MP4, WebM, HLS, live streams; one encode per channel, no matter how many watch
- **Transport**: WebRTC (DTLS-SRTP), directly or through [mumpeer](https://github.com/Mumcord/mumpeer), which needs no change

Off in every channel until someone with Mumble's Write permission turns it on in the channel's settings in mumh5.

## Start

Needs Node 22.18 or newer, for files ffmpeg with ffprobe, and a Mumble server with Ice on.

```bash
npm ci --omit=dev
cp deploy/example.env .env      # set the address, the Ice secret and the relay
node --env-file=.env src/main.ts
```

To try it on your own computer with a Mumble server and mumh5: [docs/local.md](docs/local.md).

Docker, systemd, the reverse proxy and the ports are in [docs/deployment.md](docs/deployment.md).

## Documentation

- [Technical plan and architecture](docs/architecture.md)
- [Deployment and all settings](docs/deployment.md)
- [Local test setup](docs/local.md)
- [Protocol between client and service](docs/protocol.md)
- [How mumpeer is used, and what had to change for it](docs/mumpeer.md)
- [Limitations](docs/limitations.md)

## Development

```bash
npm run check      # types
npm test           # unit tests
npm run test:e2e   # the whole service against a real Mumble server, see the head of the file
```

## License

GPL-2.0-or-later, see [LICENSE](LICENSE). The service links [ZeroC Ice for JavaScript](https://github.com/zeroc-ice/ice), which is GPL-2.0. ffmpeg runs as a separate program. `src/ice/MumbleServer.ice` comes from [Mumble](https://github.com/mumble-voip/mumble) under the BSD license in [src/ice/LICENSE.mumble](src/ice/LICENSE.mumble).
