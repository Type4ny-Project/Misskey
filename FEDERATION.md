# Federation

## Supported federation protocols and standards

- [ActivityPub](https://www.w3.org/TR/activitypub/) (Server-to-Server)
- [WebFinger](https://webfinger.net/)
- [HTTP Signatures](https://datatracker.ietf.org/doc/html/draft-cavage-http-signatures)
- [NodeInfo](https://nodeinfo.diaspora.software/)

## Supported FEPs

- [FEP-67ff: FEDERATION.md](https://codeberg.org/fediverse/fep/src/branch/main/fep/67ff/fep-67ff.md)
- [FEP-c0e0: Emoji reactions](https://codeberg.org/fediverse/fep/src/branch/main/fep/c0e0/fep-c0e0.md) (draft)
- [FEP-844e: Capability discovery](https://codeberg.org/fediverse/fep/src/branch/main/fep/844e/fep-844e.md) (advertisement only)

### FEP-c0e0: Emoji reactions

- Sends reactions as `Like` activities with a `content` property (the "Like with content" form defined by FEP-c0e0). Unicode reactions are a single grapheme; custom emoji reactions are `:shortcode:` (or `:shortcode@host:` for a remote custom emoji) and carry a `tag` with an `Emoji` object whose `name` is enclosed in colons.
- Receives `Like` (with `content`), `EmojiReact` and `EmojiReaction` activities and stores them as reactions. `Undo` of these activities removes the reaction.
- Reactions can be retracted with a standard `Undo` activity.
- The optional `emojiReactions` collection is not exposed.

### FEP-844e: Capability discovery

Every local actor document includes a `generator` property declaring the specifications this server implements:

```json
{
  "generator": {
    "type": "Application",
    "implements": [
      {
        "href": "https://w3id.org/fep/c0e0",
        "name": "FEP-c0e0: Emoji reactions"
      }
    ]
  }
}
```

The `implements` term is defined inline in the document's `@context` using the same IRI as the FEP-844e context (`https://w3id.org/fep/844e/implements`), so receivers do not need to fetch an additional remote context.

Advertising a capability means this server can interpret the specification. It is not a promise that every user or note accepts emoji reactions: a note's `reactionAcceptance` setting (for example `likeOnly`) can still reject or downgrade reactions from remote actors.

## NodeInfo

Following the conventions used by kmyblue and mkkey, NodeInfo 2.0/2.1 metadata includes:

| Field | Description |
| --- | --- |
| `upstream.name` / `upstream.version` | Upstream software this server is based on (`misskey`) and its base version |
| `features` | `["emoji_reaction"]` when this server accepts and sends emoji reactions |
| `maxReactionsPerAccount` | Server-wide maximum number of reactions one account can add to a single note. The effective limit for a user is determined by their roles and may be lower |

`features` is a free-form array in NodeInfo metadata, not a standardized vocabulary. `emoji_reaction` follows the name used by kmyblue (Pleroma/Akkoma use `pleroma_emoji_reactions` for the same capability).

### Reading remote capabilities

When instance metadata is fetched, the server reads the following advertisement conventions from remote NodeInfo and stores the capability and limit on the instance:

| Software | Advertisement |
| --- | --- |
| kmyblue, CherryPick, Cluckey (mkkey), this fork | `metadata.features` includes `emoji_reaction` |
| Pleroma, Akkoma, Rebased | `metadata.features` includes `pleroma_emoji_reactions` (Akkoma also uses `custom_emoji_reactions`) |
| Fedibird | `metadata.fedibird.activitypub.supported` includes `emoji_react` |
| PieFed | `metadata.capabilities` includes `fep-c0e0` |
| Cluckey (mkkey), this fork | `metadata.maxReactionsPerAccount` (number) |

If NodeInfo does not advertise a limit and the server is Mastodon-compatible (`mastodon`, `fedibird`, `kmyblue`, `hollo`, or `metadata.upstream.name` is `mastodon`), the server also reads `/api/v1/instance`: `configuration.emoji_reactions.max_reactions_per_account`, `configuration.reactions.max_reactions`, and `fedibird_capabilities` containing `emoji_reaction`. These fields are vendor extensions of the Mastodon-compatible API, not part of Mastodon's own specification. Pleroma/Akkoma reactions without an advertised limit are treated as allowing 3, following mkkey.

- If the target server is known not to support emoji reactions, reactions are sent as a plain `Like` (`❤️`) and notes from that server are presented as like-only. Software that does not advertise emoji reaction support is detected by a hardcoded list (`mastodon`, `hometown`) as a migration bridge; positive advertisements take precedence over the list.
- Servers that neither advertise support nor are in the list are treated as **supporting** emoji reactions (unknown is allowed). If a server does not advertise a limit, it is treated as allowing a single reaction per account (same as mkkey).
- When a reaction is added to a note, the effective limit per account is `min(user's role limit, advertised limits of the target note's server and the reacting account's server)`. A smaller user limit is always respected. If the effective limit is 1, adding a different reaction replaces the existing one.

## Acknowledgements

- [kmyblue](https://github.com/kmyblue/kmyblue): NodeInfo `metadata.upstream` and `metadata.features` (`emoji_reaction`).
- [mkkey / Cluckey](https://github.com/emtkmkk/mkkey): NodeInfo `metadata.maxReactionsPerAccount`, reading remote advertised limits (including the Mastodon-compatible instance API fallback) to bound reactions, treating servers without an advertised limit as single-reaction, and replacing the existing reaction when only one is allowed.

Respect to kmyblue and mkkey for openly sharing their implementations.

## ActivityPub in Misskey

Misskey uses several non-standard extensions (prefixed with `_misskey_`), which are documented in [the Misskey Hub](https://misskey-hub.net/).
