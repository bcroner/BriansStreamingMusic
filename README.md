# Brian's Streaming Music

An open-source alternative to SoundCloud that you run yourself. Musicians upload tracks, listeners stream them and leave comments at exact moments in the song.

Separate servers can connect: follow an artist on another server and their tracks arrive in your feed.

Version 0.2. It works end to end and has a test suite, but nobody has run it in public yet.

## Run it

You need [Node.js](https://nodejs.org) 22.13 or newer and [ffmpeg](https://ffmpeg.org). There is nothing else to install.

```sh
brew install node ffmpeg   # on a Mac
npm start
```

Open <http://localhost:8080>, create an account and upload something. Everything is stored in the `data` folder.

Or with Docker: `docker compose up --build`

## What it does

**For musicians**
- Upload WAV, FLAC, AIFF, MP3, OGG, M4A and more, several at once. The original file is kept exactly as uploaded.
- Publish to everyone, or share by private link. A private link can be replaced if it gets out.
- Artwork, tags, genre, description, Creative Commons licenses and optional downloads of the original.
- Play counts for this week and all time.
- Every profile is also a podcast feed, at `/your-handle/feed.xml`.
- An embeddable player for other sites, with oEmbed.
- One-click export of everything you made, and real account deletion.

**For listeners**
- The waveform shows what the music is doing: blue is bass, pink is the middle, yellow is treble.
- Comments pinned to a moment, shown as the track plays.
- Likes, reposts, follows, playlists, tags and search.
- Music keeps playing as you move around the site. Keyboard and lock-screen controls work.
- Loud masters are turned down so tracks sit at a similar level. This can be switched off.

**How things are ordered**
- *Following* is everything the people you follow posted or reposted, newest first. Nothing is ranked or inserted.
- *Most played* is a plain count of the last seven days.
- A play counts after 30 seconds of listening, or half of a shorter track, at most once per listener per hour. Artists' own plays don't count. The browser reports plays, so a determined person could still inflate them.

**Privacy.** No email address, no ads and no analytics. A listener's browser only ever talks to the server they are on. Listener addresses are hashed with a key that is thrown away at every restart.

## Settings

Set these as environment variables.

| Name | Default | What it does |
| --- | --- | --- |
| `PUBLIC_URL` | | The address people use, such as `https://music.example.com`. Set this in public; `https` also turns on secure cookies. |
| `FEDERATION` | `off` | `on` connects to other servers. Needs `PUBLIC_URL`; see below. |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | Where to listen |
| `DATA_DIR` | `data` | Where the database, audio and pictures go |
| `SITE_NAME` | Brian's Streaming Music | Name shown on the site |
| `REGISTRATION` | `open` | `closed` stops new accounts |
| `MAX_UPLOAD_MB` | `1024` | Largest single file |
| `QUOTA_MB` | `0` | Storage per account; `0` is unlimited |
| `STREAM_KBPS` | `160` | Quality of the AAC streaming copy |
| `TRUST_PROXY` | | `1` when behind a reverse proxy that sets `X-Forwarded-For` |
| `FFMPEG`, `FFPROBE` | `ffmpeg`, `ffprobe` | Location of the tools |

## Connecting to other servers

Set `FEDERATION=on` and `PUBLIC_URL=https://your.address`. Choose the address carefully: other servers know your people by it, so changing it later cuts every connection.

Everyone then has a full address such as `@ann@music.example.com`, shown on their profile. Type someone's address, or paste a link to their profile or a track, into the search box to open them on your own server. From there you can follow, play, like, repost and comment as usual.

- **What travels:** public tracks with their details, artwork and waveform; likes, reposts and public comments. Private tracks never leave, nor do comments on them.
- **Who is in charge:** the artist's server. When they edit, hide or delete a track or remove a comment, connected copies follow.
- **Audio stays at its source.** Your server relays it to your listeners, so the artist's server sees your server and not the listener. Relayed audio uses your bandwidth.
- **Play counts are not combined.** Plays on your server don't add to the count on the artist's server.
- **New** and **Most played** list your own server only. Following, search and tags include tracks your server knows from elsewhere.
- **Moderation:** at `/admin` you can block a server, which removes everything from it and its subdomains. You can also take down single tracks or suspend single people from elsewhere, for your server only.
- **Deleting is a request.** Other servers running this software honour it; nobody can force one that doesn't.

It uses [ActivityPub](https://www.w3.org/TR/activitypub/), the standard behind Mastodon, with WebFinger and signed requests. It is designed so Mastodon users can follow artists here and reply to tracks, but it has only been tested between servers running this software. Messages signed with the newer RFC 9421 method are not understood yet.

## Running it for the public

1. Put it behind a reverse proxy with HTTPS, such as Caddy or nginx. Set `PUBLIC_URL` and `TRUST_PROXY=1`, and raise the proxy's upload limit to match `MAX_UPLOAD_MB`.
2. Make yourself an admin: `npm run admin -- make-admin your-handle`. Reports then appear at `/admin`, where you can take tracks down or suspend accounts.
3. There is no email, so forgotten passwords are reset by you: `npm run admin -- reset-password their-handle`.
4. Back up the data folder. Stop the server first, or use `sqlite3 data/music.db ".backup copy.db"` for the database.
5. Hosting other people's music has legal duties that differ by country, such as registering a copyright agent in the United States. The report tool helps, but it is not legal advice or compliance by itself.

## Not built yet

- Moving an account from one server to another
- Paying artists: tips, sales or subscriptions
- Phone apps and offline listening
- Resumable uploads, adaptive bitrate and object storage or a CDN
- Importing from SoundCloud
- Blocking people, direct messages and email

It runs as one process on one machine and converts one upload at a time. That suits a label, a scene or a community, not a site the size of SoundCloud.

## Code

There are no package dependencies: the server uses Node's own HTTP and SQLite, and the browser code has no build step.

| File | What is in it |
| --- | --- |
| `src/app.js` | Every route and who may do what |
| `src/audio.js` | Converting uploads, waveform and loudness analysis |
| `src/db.js` | Tables and migrations |
| `src/federation.js` | Connecting to other servers: what is sent, and what is believed |
| `src/remote.js` | Safe requests to other servers, and signatures |
| `src/auth.js`, `src/http.js` | Passwords, sessions, rate limits; files and requests |
| `public/app.js` | The pages |
| `public/player.js`, `public/wave.js` | Playback and waveform drawing |
| `test/` | Tests; run `npm test`. The federation tests run three servers and a hostile one. |

## License

[GNU AGPL 3.0](LICENSE). If you run a changed version for other people, you must offer them its source. The font, Familjen Grotesk, is under the [SIL Open Font License](public/fonts/OFL.txt).
