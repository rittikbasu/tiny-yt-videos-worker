# tiny-yt-videos-worker

a tiny, no dependencies cloudflare worker that returns a list of all the videos on a youtube channel as json.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/rittikbasu/tiny-yt-videos-worker)


## why i built this

i know `yt-dlp` exists but i wanted a tiny api i can hit from anywhere (mostly from places where i can't run heavy cli tools) and quickly get a list of all the videos for a channel. i had a project idea and needed a fast, no deps api endpoint for this task. so i built this worker.

### what this is

- **a cloudflare worker**: that scrapes the channel’s `/videos` page, reads the embedded json then follows continuation tokens to fetch more.
- **works with both**: `@handle` or `uc… channel id`.
- **returns**: channel metadata and a list of videos.
- **no external libraries**.

### usage

- endpoint

  - `GET /?channel=@handle&max=number|all`
  - `GET /?channel=UCxxxxxxxxxxxxxxx&max=number|all`

- examples

  - `/?channel=@fireship&max=200`
  - `/?channel=UCsBjURrPoezykLs9EqgamOA&max=all`

- input rules

  - **channel** must be `@handle` or a `uc…` channel id. that’s it.
  - **max** can be a number or `all` (but we cap at 990 by default).

- response

  ```json
  {
  	"count": 699,
  	"title": "Fireship",
  	"description": "High-intensity ⚡ code tutorials and tech news to help you ship your app faster. New videos every week covering the topics every programmer should know. \n\nThe original home of #100SecondsOfCode #TheCodeReport and #CodeThisNotThat. Created by Jeff Delaney. \n\nBuilding an app? Get project support, advanced full courses, and more at https://fireship.io",
  	"tags": ["angular", "firebase", "web", "development", "javascript", "typescript"],
  	"subscribers": 3970000,
  	"videos": [
  		{
  			"id": "8tx2viHpgA8",
  			"title": "GPT-5 is here... Can it win back programmers?",
  			"url": "https://www.youtube.com/watch?v=8tx2viHpgA8",
  			"published": "5 days ago",
  			"duration": "4:19",
  			"views": 1203285
  		},
        ...
  	]
  }
  ```

- extras
  - when i cap due to platform limits i include:
    - `"truncated": true`
    - `"reason": "subrequest_cap"`

### limits, caps, and the constraints of workers

- i cap at **max=990** by default. why 990?
  - cpu usage is lower, fewer subrequests and i still get all the data i need.
  - i'm on the free plan and you get only 50 subrequests per request.
  - youtube usually returns 30 videos per page, so you can ideally get around 1500 videos (30 \* 50) before hitting the limit.
- if you’re on a paid plan the subrequest limit is way higher (up to 1000). that should get you 45k videos in one go if you're brave enough.
- you’d think “c'mon, no one has 45k videos that’s crazy” and i thought the same, but i tried this on the tedx channel and it had something wild like 242k+ videos. the worker tapped out and now i feel bad for the smol cpu.

### performance

- wall time for ~1k videos is ~4–5s (network-bound).
- cloudflare cpu time sits near **150–200ms** for ~1k videos in my tests.
- i enabled cloudflare’s **smart placement** so the worker runs closer to youtube and shaves a bit off the wall time.

### caching

- **final json**: cached at the edge per full request url. 300s ttl; so repeat calls are instant.
- **youtube html**: i also cache the first `/videos` html for 5 minutes. this means we're sending less requests to youtube and it also speeds up the initial 30 videos before we get more.

### why not exact upload dates?

exact timestamps require one extra request per video. on the free plan you get 50 subrequests total so you’d only be able to fetch 25 videos with exact dates before hitting limits. i kept the “published” text for speed and simplicity.

### local dev

- `npm i`
- `npm run dev`
- `wrangler tail` to watch logs (use `--level=debug` if needed)

### contributing

if you've got any ideas to bring down cpu usage or latency please send a PR. _tiny_ improvements welcome.
