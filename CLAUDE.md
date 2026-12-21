# PlayPot rules that must never be broken

These are product decisions made by the owner. Do not change them, work around them or "make an exception" without the owner saying so in plain words.

1. **No PlayPot account, no playing.** Anything that can put money into a match (post an offer, accept, start, open a weekly session) needs a logged-in playpot.gg account that owns the wallet. Wallets alone never play. Taking money OUT (withdraw, cancel, concede, dispute, claim, end a session) is never blocked.
2. **No weekly play session, no playing.** Posting, accepting and starting need a live on-chain weekly session. If either player lacks one, the app prompts that player to log in or start a session. There is no per-match wallet signature to fall back on in the product (the contract keeps `startWithAuthorizations` only as a lower-level tool).
3. **One wallet signature a week.** A player signs one USDC permit that names a "pocket" address derived from the session rules (key, daily limit, expiry). After that, posting, accepting and Start happen in our own modals with no wallet popup. The daily limit ($200) and expiry (7 days max) are enforced on-chain.
4. **Money stays in the player's wallet** until both players have started a match; winnings are paid back to the wallet automatically.
5. Testnet only (Base Sepolia). Rake: 7% for pots of $10-99, 5% for $100-999, 3% for $1,000+. Minimum stake $5.

6. **Disconnects.** A match that loses a connection is paused, not ended. The player who dropped gets up to three 40-second windows to come back; failing the third, they lose the match by default. Every offer carries a penalty chosen by whoever posts it: none (both stakes returned) or 25% of the defaulter's stake (the other player is returned their stake plus that penalty, less PlayPot's 10% fee on the penalty only). No rake on a default. If both players are gone, or the fault is ours (server or tunnel), both stakes are returned in full with no penalty. Choosing "leave match" is a default at once.
