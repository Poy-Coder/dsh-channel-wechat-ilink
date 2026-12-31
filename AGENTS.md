# AGENTS.md — installing the WeChat channel

This bundle carries the same channel framework as `dsh-channel-feishu`, but the
transport is WeChat (iLink / ClawBot). The steps that differ:

## 0. Multi-account (0.1.37+)

- `accounts: [{ id, label, accountId, botToken?, allowedUsers? }]` turns one row
  into several bots: each account gets its own state file
  (`<state>-<id>.json`), its own session, and a sub-workspace
  (`<workspacePath>/<label>`). `allowedUsers` on an account overrides the global list.
- `wechat-login.mjs --account <id>` writes `~/.dsh/wechat-accounts.json`; new
  entries there are picked up within 15 s without a restart. Removing an account
  still needs a restart.
- Single-account rows (no `accounts`) keep the old file layout unchanged.
- **Not verified on a real device with two accounts yet** — issues welcome.

## 1. Install

```bash
dsh plugin add dsh-channel-wechat-ilink
```

The row is inserted by the bundle patch and defaults to `provider: wechat`.
Inbound defaults to off; enabling it lets allowed senders drive the local agent,
so ask first. With an empty `allowedUsers`, the account that scanned the QR is
bound as the owner automatically, and every other sender is refused.

## 2. Log in

**Your job is to finish this for the user, not to hand them a command to run.**

1. `node scripts/wechat-login.mjs --begin` — prints JSON with `url`, `qrImage`,
   `expiresInMinutes` (about 5). It does **not** wait.
2. **Show the code yourself**, by what exists:
   - **Web GUI, first install: the user has no channel yet — that is why they are
     installing this one, so `wechat_send_file` does not exist.** Use `present` with the
     `qrImage` path and give `url` as text too. `present` shows after the turn ends; the
     user scans, then says so in the next turn.
   - **An already working IM session**: send `qrImage` with the file tool.
   - A terminal QR is invisible to someone talking to you in a chat.
3. `node scripts/wechat-login.mjs --poll` — exit 0 = logged in and saved, exit 2 =
   **still waiting, not an error**, exit 1 = failed or expired.
4. Then continue: enable `inboundEnabled` in the profile row, restart, send a test
   message, run §3.

The token lands in `~/.dsh/wechat-channel.json` (0600). Never paste it into chat, a
commit, or the patch file. `node scripts/wechat-login.mjs --qr` is the old
print-and-wait form for a human at a terminal; agents should not use it.

## 3. Verify

1. `wechat_channel_status` → `configured: true`, `tokenOk: true`,
   `poll.lastOkAt` moving.
2. Send one WeChat message; the answer arrives in parts and a workspace row
   appears in the GUI.
3. `node scripts/wechat-e2e.mjs` replies "第 1/2 段" / "第 2/2 段".

## 4. Restart DSH

Plugin code loads at startup; a `dsh plugin add` without a restart keeps the old
build running — the classic "I updated it and nothing changed".

## Stability notes (do not mis-diagnose)

- **No history API.** iLink exposes only `getupdates` long polling. There is no
  way to pull "what was said while we were down"; two timers cover it instead:
  a poll that does not complete within ~2 minutes is aborted and rebuilt
  (`channel rebuild`), and a cursor idle for 20 minutes is reset once
  (`channel cursor-reset`, messages older than 30 minutes are skipped).
- **One bot per account.** A second process polling the same bot token competes
  for `getupdates`; use one DSH per WeChat bot.
- **`errcode -14` means back off.** The plugin pauses all requests for an hour
  rather than hammering the API; re-login with the QR script if it persists.
- **Re-login to a different bot (0.1.47).** The state file records the
  `ilink_bot_id` that wrote it. A different bot at startup drops the old
  session→chat map, owner and inbound queue (the dedupe set survives) but keeps the
  default chat, because that is the person's `ilink_user_id`. Context tokens are
  stored per bot (`<ilink_bot_id>|<userId>`), so two bots of one WeChat user no
  longer echo each other's token; pre-0.1.47 entries serve only the single-account
  bot in `wechat-channel.json`.
- **Outbound media must round-trip (0.1.48, issue #7).** `aesEncrypt` runs
  `update` and `final` on ONE `aes-128-ecb` cipher. A second cipher for
  `final()` only emits the padding block, so any plaintext whose length is not a
  multiple of 16 lost its tail silently (upload returned ok, the phone opened a
  truncated file). The test uploads 0/1/15/16/17/20/31/32/33/48/64/65-byte files
  and an image, then decrypts the captured upload body.
- **Voice inbound is text from `voice_item.text` (0.1.48, issue #6).**
  `item.type=3` is `ITEM_VOICE`; its transcript joins the prompt after any
  `text_item` (joined with `\n`). A voice item with no/blank transcript sets
  `unsupported = 'voice:no-text'`, which drops the message loudly instead of
  starting an empty turn. The SILK audio is never decoded.
- **DSH 0.4.x range (0.1.49).** The generated manifest inherits the shared
  source range `>=0.2.2-rc.3 <0.5.0` (no longer `<0.4.0`). 0.4.1-alpha.1 is
  accepted; 0.5.0 is still rejected. The built-in runtime-mismatch warning reads
  the same manifest. This release also carries the shared 0.9.60 framework
  fixes: a bare `/new` remembers the new session→chat binding immediately, and
  a stale default-chat marker self-heals after a positive probe or successful
  send (startup probe plus capped backoff while stale).

## Releasing

This bundle ships alongside `dsh-channel-feishu` from the same source tree, so it
inherits the same release rules (see that package's AGENTS.md §10): never publish a
tarball whose contents were not checked (`pack-check.ps1` runs before `npm publish`),
and start every release note with `安全：` / `修复：` / `功能：` / `文档：` so the
upgrade notice in `/status` says whether the update matters.
