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

## ActivityPub in Misskey

Misskey uses several non-standard extensions (prefixed with `_misskey_`), which are documented in [the Misskey Hub](https://misskey-hub.net/).
