# Local test setup

`deploy/local` starts everything on one computer, reachable from that computer only: a Mumble server, this service built from the checkout and, if you want, mumh5 in the browser. It needs Docker on Linux, because two of the containers use the host's network.

```bash
docker compose -f deploy/local/compose.yml up -d --build                 # Mumble and this service
docker compose -f deploy/local/compose.yml --profile web up -d --build   # and mumh5 in the browser
```

| What | Address |
| --- | --- |
| mumh5 in the browser | http://127.0.0.1:18480 |
| Mumble server | `127.0.0.1:64766`, user `SuperUser` with password `local` |
| This service | http://127.0.0.1:18471/v1/capabilities |

The browser version is built from a mumh5 checkout in `../mumh5`; the first build takes some minutes. The desktop app works as well: add the server there.

Then join as `SuperUser`, right-click a channel > Media player, and turn it on.

## Settings

Copy `deploy/local/example.env` to `deploy/local/.env`. It can turn on the browser version for good (`COMPOSE_PROFILES=web`), name another mumh5 checkout (`MUMH5_DIR`) or a folder with player add-ons (`ADDONS_DIR`, by default `deploy/local/addons`), and turn on files (`MEDIA_FILES=on`). Restart the browser version after changing add-ons: `docker compose -f deploy/local/compose.yml --profile web restart web`.

## Stop

```bash
docker compose -f deploy/local/compose.yml --profile web down      # -v also deletes users, channels and the library
```

The containers come back with Docker after a restart of the computer.

mumpeer is not part of it, so its route cannot be tried here. The passwords are in the file: do not use it for a real server.
