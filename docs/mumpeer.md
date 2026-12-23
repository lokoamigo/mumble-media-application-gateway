# mumpeer

## What had to change

| Part | Change |
|---|---|
| mumpeer | None. Tested with 0.5.1. |
| mumbot | None, and it is not needed for media. |
| mumh5 desktop, browser gateway | None in the relay transport. mumh5 opens the link with the same calls as for a screen share. |
| This service | Is an authorised technical publisher: it asks mumpeer for pairs through its allowlist API, with the API secret of the operator. |

mumpeer does not know Mumble logins. It forwards between two certificate hashes that someone with the API secret registered. For screen sharing that someone is mumbot; for media it is this service, so no login and no assumed identity is needed.

## One listener

```mermaid
sequenceDiagram
  participant C as mumh5
  participant S as Service
  participant R as mumpeer
  C->>S: join, routes
  Note over S: rights, limits,<br/>throwaway certificate
  S->>R: POST /v1/pairs: both certificate hashes
  R-->>S: pair token
  S->>R: opens its side of the pair
  S-->>C: offer, relay address, fingerprint, token
  C->>R: opens its side with its Mumble certificate
  C->>S: answer
  S->>R: WebRTC, encrypted end to end
  R->>C: forwarded
  Note over C,S: until leave, or the right is lost
  S->>R: DELETE /v1/peers/{hash}
```

1. mumh5 asks to `join` and names the routes it accepts.
2. The service checks the rights, makes a throwaway certificate, and registers a pair of that certificate and the listener's Mumble certificate (`POST /v1/pairs`, `use: "screen_share"`, the purpose mumpeer has for media between two sides).
3. The listener gets the relay's address, fingerprint and the pair token over its authenticated connection. The token works only with that listener's own certificate and only for this pair.
4. Both sides bind. WebRTC runs inside, still encrypted end to end between service and listener.
5. At the end, or when the right to listen is lost, the service revokes the throwaway certificate (`DELETE /v1/peers/{hash}`), which ends the pair at the relay as well.

A certificate per listener is needed because mumpeer allows four sessions per certificate. It also means that a leaked token is worth nothing after the connection.

## Broadcasts were examined and are not used

mumpeer can also fan out one publisher to many viewers, which would save upload from the service to the relay. It was not used because:

- Its payload is Mumcord's own unit format, not WebRTC. A mumh5 client would need a second player based on WebCodecs, with its own jitter buffer and audio/video sync, and WebCodecs is not available in every supported browser.
- The browser gateway has no path for broadcasts, only for pairs.
- Viewers of the direct route would need WebRTC anyway, so there would be two media paths to keep in step.

The costly parts, fetching and encoding, still happen once. What multiplies is only the copying of finished packets. If the service and mumpeer run on the same host, that copying does not touch the network.

## Settings to check

- `public_host` in mumpeer must be the name people use for the Mumble server, otherwise browsers are refused by the gateway and mumh5 in automatic mode does not see it as the same host.
- mumpeer's limits: 50 sessions and 200 Mbit/s in total and 10 Mbit/s per session by default. Every listener is one session.
- Browser version: the relay's TLS port must be in the gateway's `MUMH5_MUMPEER_PORTS`.
