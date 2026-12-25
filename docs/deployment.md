# Deployment

The service belongs on the host of the Mumble server, or in the same private network: Ice is not encrypted.

```mermaid
flowchart LR
  client["mumh5"]
  subgraph host["Host"]
    proxy["Reverse proxy<br/>TCP 443"]
    gw["Gateway<br/>127.0.0.1:8470"]
    murmur["Mumble server<br/>TCP and UDP 64738"]
    relay["mumpeer<br/>its public port"]
  end

  client -->|"HTTPS, WSS"| proxy --> gw
  client -->|"voice, chat"| murmur
  gw -->|"Ice, TCP 6502<br/>never public"| murmur
  gw -->|"API, TCP 7480<br/>never public"| relay
  client <-->|"way 1: relay"| relay
  gw <-->|"media"| relay
  client <-->|"way 2: direct,<br/>UDP 50000-50199"| gw
```

The ports are the defaults. One of the two ways for the media is enough.

## 1. Ice in Murmur

```ini
; mumble-server.ini
ice="tcp -h 127.0.0.1 -p 6502"
icesecretwrite=<a long random value>
```

`openssl rand -hex 32` makes one. The service needs the write secret, because sending a message to a session counts as a write. Never publish the Ice port.

## 2. Address

mumh5 reaches the service by HTTPS and WebSocket. Put it behind the reverse proxy that you already have; any path works.

Caddy:

```caddy
voice.example.com {
  handle_path /media/* {
    reverse_proxy 127.0.0.1:8470
  }
}
```

nginx:

```nginx
location /media/ {
  proxy_pass http://127.0.0.1:8470/;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 1h;
  proxy_request_buffering off;
  client_max_body_size 1024m;   # as MEDIA_MAX_UPLOAD_MB
}
```

Then `MEDIA_PUBLIC_URL=https://voice.example.com/media`. Use the host name of the Mumble server if you can: people who set mumh5 to Mumpeer only are otherwise left out. Without a proxy, set `MEDIA_TLS_CERT` and `MEDIA_TLS_KEY` and let `MEDIA_LISTEN` be a public address.

## 3. How the media gets out

At least one of:

- **mumpeer**: `MUMPEER_API` and `MUMPEER_API_SECRET`, as in mumbot's configuration. Listeners do not see the media server's address and it does not see theirs. See [mumpeer.md](mumpeer.md) for its limits.
- **Direct UDP**: `MEDIA_DIRECT=on`, open `MEDIA_UDP_PORTS` in the firewall (one port per listener, and some to spare for people who reconnect), and set `MEDIA_PUBLIC_IPS` when the host is behind NAT or in Docker without host networking.

With mumpeer set, the direct way is off unless you turn it on or give public addresses.

## 4. Run it

**Docker**: `deploy/compose.yml`, with `deploy/example.env` as `.env`. It uses host networking, so that Ice, mumpeer's API and the UDP ports need no mapping. Built images are at `ghcr.io/lokoamigo/mumble-media-application-gateway`, tagged `latest` and `sha-<commit>`.

**systemd**: put the checkout in `/opt/mumble-media-application-gateway`, run `npm ci --omit=dev`, the settings in `/etc/mumble-media-application-gateway.env` (mode 0600), and install `deploy/mumble-media-application-gateway.service`.

Check with `curl https://voice.example.com/media/v1/capabilities`. Then, in mumh5: right-click a channel > Media player, with Mumble's Write permission there.

## Settings

| Variable | Default | |
|---|---|---|
| `MEDIA_LISTEN` | `127.0.0.1:8470` | HTTP address |
| `MEDIA_PUBLIC_URL` | | what clients are told, `https://` |
| `MEDIA_TLS_CERT`, `MEDIA_TLS_KEY` | | PEM files, to serve HTTPS itself |
| `MEDIA_DATA_DIR` | `data` | database and uploads; back this up |
| `MUMBLE_ICE` | `127.0.0.1:6502` | |
| `MUMBLE_ICE_SECRET` or `_FILE` | | required |
| `MUMBLE_SERVER_ID` | `1` | virtual server |
| `MUMPEER_API` | | `http://` only on loopback, else `https://` with `MUMPEER_API_FP` |
| `MUMPEER_API_SECRET` or `_FILE` | | |
| `MUMPEER_DIAL_HOST` | the relay's public host | how the service itself reaches the relay |
| `MEDIA_FILES` | `off` | `on`: the service takes uploads and links to files, video and HLS, and sends them to the listeners. Off, it only keeps queue, rights and time, and sends no sound or picture itself; then the settings for mumpeer, UDP, ffmpeg, bandwidth and storage below have no effect |
| `MEDIA_DIRECT` | see above | `on` or `off` |
| `MEDIA_PUBLIC_IPS` | | comma-separated |
| `MEDIA_UDP_PORTS` | `50000-50199` | |
| `MEDIA_ALLOW_HOSTS` | | hosts that may be fetched although they are private or this machine itself, for a media server in your own network |
| `MEDIA_VIDEO_CODEC` | `vp8` | or `h264` |
| `MEDIA_VIDEO_KBPS`, `_HEIGHT`, `_FPS` | `2500`, `720`, `30` | upper limits |
| `MEDIA_AUDIO_KBPS` | `160` | |
| `MEDIA_ADDONS` | `on` | `off`: no titles that add-ons in the clients play |
| `MEDIA_MAX_CHANNELS` | `4` | playing at the same time |
| `MEDIA_MAX_LISTENERS`, `_PER_CHANNEL` | `100`, `25` | |
| `MEDIA_MAX_EGRESS_MBPS` | `200` | all listeners together |
| `MEDIA_MAX_UPLOAD_MB` | `1024` | one file |
| `MEDIA_CHANNEL_STORAGE_MB`, `MEDIA_STORAGE_MB` | `5120`, `20480` | |
| `MEDIA_MAX_QUEUE`, `MEDIA_MAX_LIBRARY` | `500`, `500` | entries per channel |
| `MEDIA_FFMPEG`, `MEDIA_FFPROBE` | from `PATH` | |
| `MEDIA_LOG` | `info` | `debug`, `info`, `warn`, `error` |

## Security

- Only Murmur decides who someone is. The service gets no passwords, and clients get no secret of the server.
- Addresses that people enter are fetched only when they lead to public addresses, checked again for every redirect and HLS segment. This machine's own public addresses are refused too; behind NAT it knows them from `MEDIA_PUBLIC_IPS`. Other machines of yours with public addresses are not: if they trust this host, limit what it may reach in the firewall. Do not put hosts into `MEDIA_ALLOW_HOSTS` that answer more than media.
- With `MEDIA_FILES=on` people share files through your server. Who may add them is a rule of each channel; whether they may be shared is up to them and you.
- A station's address goes to everyone who may listen, since their own players need it. Do not add addresses with a private key in them.
- Uploads are stored under random names, checked with ffprobe and never executed or served back.
- Keep ffmpeg up to date: it reads files from strangers. The systemd unit and the container run it without privileges.
