# ScruNo

Multiplayer UNO-style card game using **NIP-07 (`window.nostr`)** browser-extension authentication and **`scruple-mint`** eCash buy-ins over the Scruple (`XSL` / `℈`) stack.

> **WARNING: Experimental & Unaudited Mint**
>
> `scruple-mint` is experimental, unaudited software. Keep buy-in soft caps conservative (`MAX_BUY_IN_GRAINS`), never deposit more `XSL` than you can afford to lose, and use `MINT_MODE=mock` for local testing.

## Features

- Classic 108-card deck (`0`–`9`, `Skip`, `Reverse`, `Draw Two`, `Wild`, `Wild Draw Four`) for 2–6 players.
- Reverse acts as Skip in 2-player matches.
- Draw 1 card from the deck when you want or can't play; immediately play the drawn card or pass.
- Provably fair commit-reveal SHA-256 + rejection-sampled HMAC-SHA256 Fisher-Yates deck shuffles (and discard reshuffles).
- Winner takes the exact room buy-in pool (`sum(payouts) === totalBuyIns`), with operator-absorbed swap fees (capped by `MAX_ABSORBED_SWAP_FEE_GRAINS`).

## Quick Start

```bash
cp .env.example .env
npm start
```

Open `http://127.0.0.1:3003` in a browser with a NIP-07 extension (e.g. Alby or nos2x).

Run tests:

```bash
npm test
```
