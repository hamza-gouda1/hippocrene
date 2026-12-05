# Security Policy

## Reporting a vulnerability

If you find a security or privacy issue in Hippocrene, please report it privately using GitHub's **Report a vulnerability** button on the repository's **Security** tab (`Security -> Advisories -> New draft security advisory` / Private Vulnerability Reporting), rather than opening a public issue.

## Security and privacy boundaries

Hippocrene is designed to handle untrusted metadata, untrusted image URLs, optional local audio levels, and optional OAuth tokens without elevating privileges or persisting secrets to disk:

- **User-local installation only:** `install.sh` and `uninstall.sh` install solely into the current user's `$XDG_DATA_HOME/gnome-shell/extensions/hippocrene@hamza-gouda` directory and refuse to run under `sudo`.
- **Untrusted artwork URLs (`extension/lib/artworkLogic.js`, `extension/lib/artwork.js`):**
  - Accepts `file:`, `http:`, and `https:` URIs only; rejects embedded userinfo (`user:pass@`), invalid ports, `https:` to `http:` downgrades, and more than 3 redirects.
  - Checks resolved DNS addresses and connected peer addresses against public-IP rules before reading: loopback (`127.0.0.0/8`, `::1`), RFC 1918 private networks, link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), unique local IPv6 (`fc00::/7`), multicast, documentation ranges, and IPv4-mapped/compatible/NAT64 addresses are blocked on web requests. Local `file:` covers from local players remain allowed.
  - Enforces content-type checks (`image/*`, `application/octet-stream`, or absent; refuses `text/html`), an 8 MiB download cap, a 10 s timeout, a 40-megapixel ceiling, and off-process image decoding via `gdk-pixbuf-thumbnailer`. Spotify queue covers are the one exception to off-process decoding: they are at most 320 × 320 pixels, so they decode in the Shell, still behind every check above.
- **MPRIS input (`extension/lib/mprisLogic.js`, `extension/lib/mpris.js`):** All player properties are treated as untrusted, clamped safely without splitting UTF-16 surrogate pairs, never interpreted as Pango markup, and oversized 64-bit lengths/positions avoid rounding warnings via `BigInt`.
- **Audio helper (`helper/`):**
  - Captures strictly from the PulseAudio/PipeWire monitor constant `@DEFAULT_MONITOR@` (speaker output). No CLI flag, environment variable, or fallback can request a microphone.
  - `live-levels` is **off** by default. Only three 8-bit frequency bands (`bass`, `mid`, `treble`) leave the helper; raw audio stays in a single overwritten buffer and is never stored, logged, or sent over the network.
  - Hippocrene never imitates another application ID or modifies GNOME Shell's privacy indicator to hide GNOME's microphone icon.
- **Optional Spotify integration (`extension/lib/spotifyAuth.js`, `spotifyLogin.js`, `spotifyClient.js`, `spotifySecret.js`, `prefs.js`):**
  - Uses Authorization Code with PKCE and **no client secret**, requiring each user's own Spotify Developer Client ID.
  - Preferences owns interactive browser sign-in (`spotifyLogin.js`, never loaded by the Shell), single-shot loopback callback listening exclusively on the registered `http://127.0.0.1:29173/callback`, failing rather than moving to another port when it is busy (static plain response with `Content-Security-Policy: default-src 'none'`, echoing zero input, validating single-use `state`, rejecting >8 KiB requests or slow reads), and explicit sign-out.
  - The Shell process handles only runtime API reads/toggles when signed in (`spotify-connected = true`). Processes notify each other through non-secret GSettings flags (`spotify-connected`, `spotify-auth-rev`), never passing tokens over D-Bus, GSettings, environment variables, files, or logs.
  - Tokens are stored exclusively via async `libsecret` (`Secret Service`) calls with **zero file fallback**. If Secret Service is unavailable or locked, sign-in stays unavailable.
  - HTTP requests allow HTTPS exclusively to `https://accounts.spotify.com` and `https://api.spotify.com` with `Soup.MessageFlags.NO_REDIRECT`, 10 s timeout, and a 256 KiB response limit.
  - Queue covers load only from `https://i.scdn.co`, Spotify's image host, and only while the queue is open. They go through the artwork loader above and carry no token.
- **Optional lyrics (`extension/lib/lyrics.js`, `lyricsLogic.js`, `http.js`):**
  - `lyrics-enabled` is **off** by default. While it is off the Shell imports none of these modules and holds no session, timer or request.
  - Requests go only to `https://lrclib.net` (`/api/get`, `/api/search`), only while the card is shown with its Lyrics drawer open, and carry only the song's title, artist, album and length, with no credentials or cookies.
  - The shared strict client (`http.js`) allows HTTPS to the listed origins only, follows no redirects, times out after 10 s and stops reading at 256 KiB. Lyrics text is parsed with bounded patterns, capped at 500 lines of 300 characters, and shown as plain text, never as Pango markup.
