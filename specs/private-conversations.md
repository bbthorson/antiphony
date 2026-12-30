# Private conversations: two people carrying on from an answer

**Status:** proposal, 2026-12-25 (updated 2026-12-29 with § 8 standing 1:1 voice spaces). Change A (§ 3.1, `space` filter on `dev.antiphony.audio.getRemoteThread`) is built in contract `0.12.10` (`@phonicfactory/antiphony-client` `0.6.4`; legacy REST `/api/v1/remote-posts/thread` was already retired in favor of XRPC). Live Bluesky mainnet Spaces verification passed in PR #328, and Kinship's broker/watch generalization landed in `phonicfactory/kinship` PR #8. Changes B–D are not built. Builds on [`spaces.md`](spaces.md),
[`cross-repo-design.md`](cross-repo-design.md) § 3.2 and § 3.3, and
[`audio-service-mode.md`](audio-service-mode.md).

## 1. Why

Antiphony is a question and the answers to it. What it doesn't have is what comes next: the person
who asked and one person who answered, talking to each other, with nobody else listening.

- **Vox Pop.** A caller answers a public question, and the host wants to follow up with them alone.
- **Bardcast.** A player tells the DM a secret. The DM can hear it and can't answer it there.
  (Bardcast's side is planned in its `docs/play.md`.)

Half of it exists. In a hosted thread, a reply to a reply is accepted only from the branch's two
`threadParticipants`, so only those two can **talk**. Nothing limits who can **listen**: the
follow-up lands in its parent's space, where anyone who may read the answers may read it too.

## 2. The shape

**One private space per conversation, for exactly two people, owned by whoever asked.**

```
question:      at://{asker}/dev.antiphony.audio.post/{rkey}            (or in a space)
answer:        …/{repliesSpace}/…                                      (where it always went)
conversation:  at:space/{asker}/{the app's conversation type}/{key}    (just the two)
```

- **The app decides how much one conversation covers,** through the key it picks. Antiphony only
  needs to know the two people.
  - **Vox Pop: one per prompt per pair** (decided 2026-12-25). A host and a caller who talk after three
    prompts have three conversations, each about its own prompt. A second answer to the same prompt
    carries on in the same one.
  - **Bardcast: one per pair in a campaign.** A player and their DM have one standing line, whatever
    was asked.
- **The asker's side owns it.** The space's authority is the question's: Vox Pop's or the org's DID
  for a Vox Pop question, the DM's own account for Bardcast. In audio-service mode, each person's
  messages stay in their own repo.
- **The first answer doesn't move.** It was given to the question's audience and stays there.
  `spaces.md` already fixes a post's space at creation. Only what follows is private.
- **Nothing comes out.** A reply to a post in a space is created in that space, as now. An app that
  wants to share a message asks whoever said it, and posts it again somewhere else.
- **The app names the type and the key.** The key is sealed into every URI and kept in the
  deletion ledger, so it must never hold a phone number, an email or a name. A random key is the safe
  default, with the app remembering which conversation it stands for.

**Why per prompt suits Vox Pop.** The conversation starts and ends with its prompt, so deleting the prompt
takes the whole of it. If a prompt moves to another host or org, only its own conversations are in question.
And a caller who answers two different shows on one account isn't dropped into one running thread.
The cost is that a host sees several conversations with the same caller; Vox Pop can group them by person
in its inbox without joining them up.

## 3. What has to change

### 3.1 Audio-service mode: very little

When the space is in the asker's own account, that account's host decides who gets in, and Antiphony
only processes what it's given. All of this works today:

- registering a record in the space, with a delegation (`registerPost`);
- reading the conversation, by listing the space (`listRemotePosts` with `space`), newest first.

**The trap: thread reads cross spaces.** `getRemoteThread` returns every registered post whose
`reply.root` is the root asked for, whichever space it's in. A private message that points back at
the question comes back among everyone's answers. The route is tenant-only, so nothing reaches the
public, but an app that shows a thread as it receives it would show a private message to the wrong people.

**Change A.** `getRemoteThread` and `GET /api/v1/remote-posts/thread` take an optional `space`, which
returns only that space's replies. Without it they answer as they do now, and the docs say plainly
that the page can span spaces. Leaving other spaces out by default would break a public question whose
answers live in a reply space, which is exactly Vox Pop's shape.

### 3.2 Hosted posts: a conversation space

Vox Pop's callers mostly have no DID, so their side has to be hosted. Three changes:

**Change B. `putSpace` takes `participants`:** exactly two actor ids, set when the space is created
and never changed. They're the same opaque ids as `authorId`. A space that has them is a conversation:
only those two may be the author of a post in it. The same two people can have any number of them. `participants` stays out of every URI and
record, like the other facets.

**Change C. A reply may step into its conversation.** Today a reply to a post in a space must be in
that space, because Antiphony can't tell whether another space is more private or less. With
`participants` it can. A reply may name a conversation space when:

1. its parent is an answer, not the question;
2. the space's two participants are exactly the branch's `threadParticipants` (when they have several
   conversations, the app names the right one);
3. the space has the parent's authority, as every reply does now.

Anyone who could already continue that branch can continue it privately, and nobody else can. The
StrongRefs are unchanged: `root` is the question and `parent` is the answer, so the record says what it
follows. Every other cross-space reply is still refused.

Someone who answers their own question has only themselves for a branch, so there's no conversation
to open.

**Change D. Hosted reads keep it apart.**

| Read | With a conversation |
| :--- | :--- |
| `getThread`, replies to a post | Leaves out posts in a conversation space, unless the post asked about is in it |
| `listPosts` with `rootAuthor` | Leaves them out: this feeds an app's "replies to me", which a team may share |
| `listPosts` with `space` (new) | The conversation, or any other hosted space |

Leaving them out by default is safe here, unlike in § 3.1, because the space says that it's a
conversation. Public `getThread` already returns only posts outside any space.

### 3.3 What stays the same

- **Processing and webhooks.** A message is transcribed and played like any other post, and a webhook's
  `uri` already names its space.
- **Who may hear.** The app decides, through the space's policy. `participants` limits who may post.
  It isn't a read list, because Antiphony never learns who is behind an opaque id.
- **Playback.** Signed links that expire, as for all audio in a space.
- **Not encryption.** Antiphony can process what's said, so it can read it.

## 4. Group chat is not this

Bardcast also wants everyone at a table to talk under one answer, which hosted branches refuse. That
isn't proposed here. Bardcast keeps the shape of that chat itself and uses Antiphony for the audio.
If a second app needs group threads, that's the time to put them in Antiphony.

## 5. Deleting

- **Deleting a question or an answer** follows the rules in [`deletion.md`](deletion.md) § 3.2: with
  the default `replies: delete`, hosted messages below it go too, private ones included. That errs
  towards deleting. With a conversation per prompt that's all of it; with one per pair, messages that
  follow another question stay. The app should say so before it
  asks, because someone deleting a public question may not expect to lose a private talk.
- **Deleting the conversation** is deleting its posts and then the space, which must be empty.
- **Erasing a person** removes what they said, as now. The other person's messages follow `replies`.
- **In audio-service mode** nothing cascades. Each person deletes from their own account.

## 6. Order

| Step | What | For | Contract |
| :--- | :--- | :--- | :--- |
| 1 | Change A, and a docs note that a remote thread can span spaces (**done 2026-12-27**, `0.12.10`, `@phonicfactory/antiphony-client` `0.6.4`) | Bardcast | additive |
| 2 | Changes B, C and D | Vox Pop | additive |
| 3 | A docs page: "Carry on privately" | everyone | none |

Bardcast can start before step 1 by listing the space. Step 2 should wait until Vox Pop has decided the
questions below, so it isn't built on a guess.

**Tests that matter most:** a third person can't post into the pair's space; two
conversations between the same people stay apart; a reply can't step into
someone else's conversation, or back out of one; and no thread, inbox or public read returns a private
message.

## 7. To decide

1. **D-1. What does one conversation cover?** *Decided 2026-12-25:* the app says. Vox Pop has one per prompt per
   pair (§ 2).
2. **D-2. Should a private message point back at the answer it follows?** *Recommended:* yes, optionally.
   Without it an app has to remember the link itself, and all that's needed is Change B and the
   `space` filter in Change D. With it, the
   link travels with the record. Posting with no `reply` stays possible either way.
3. **D-3. Vox Pop: does "just the two" include the host's team?** Its reply spaces are open to an org's
   members when the org says so. *Recommended:* no. The caller was told it's private, so only the
   host who opened it.
4. **D-4. Vox Pop: how does a caller with no account hear the host's reply?** Probably a text with a link
   that proves the phone again. It's Vox Pop's to design, and the feature isn't useful there without it.
5. **D-5. Who may open one?** *Recommended:* the app decides. In Vox Pop, only the host, so that callers can't
   start private conversations with strangers.

## 8. Standing 1:1 voice spaces (4-job architecture)

This section reconciles the per-prompt conversation model above with the 4-job architecture (Bridge 4) for async 1:1 voice between known peers (e.g., a future Consumer Dialer, Vox Pop DMs, or Bardcast player↔DM lines). Atmosphere Groups / `bluesky-social/group-host` deployment is explicitly out of scope here; everything below runs on user PDSes today.

### 8.1 Space shape: one standing space per pair

```
at:space/{ownerDid}/{spaceType}/{skey}
```

- Examples: `dev.antiphony.space.conversation` or `audio.voxpop.space.dm`.
- **One standing space per pair** rather than one ephemeral space per prompt. A user's active set is naturally bounded by Dunbar (~150 contacts), so Kinship's external vitality watches (`app.kinship.broker.watchSpaces` / `unwatchSpaces`, capped at `512` per device) scale cleanly without per-prompt watch proliferation.
- `skey` stays opaque (never a phone number, email, or name), matching § 2.
- Vox Pop's **per-prompt** hosted conversation choice (§ 2, D-1) remains valid for public-prompt follow-ups hosted on Vox Pop; the standing per-pair PDS space is the peer-to-peer / Dialer shape for ongoing async voice.

### 8.2 Access policy options

Either policy works on live Bluesky PDSes:

- **`com.atproto.memberspace.policy`:** Direct member list of the pair on the owner's PDS (proven live on Bluesky mainnet in PR #328, 8/8 passing).
- **`com.atproto.managedspace.policy`:** Point `managingApp` at Kinship's broker and register a `pair` policy (`app.kinship.broker.putSpacePolicy` with `{ kind: 'pair', spaceRef, peerDid, allowWrite }`), evaluated via `com.atproto.managedspace.checkAccess` (`phonicfactory/kinship` PR #8, verified live on Bluesky mainnet for `checkAccess` in `kinship` PR #7).

### 8.3 Write, read, and zero-content vitality path (audio-service mode, Phase C)

1. **Normalize audio before upload.** Normalize browser and mobile recordings to **MP3 (`audio/mpeg`)** before calling `com.atproto.repo.uploadBlob` so `blob:audio/*` and `dev.antiphony.embed.audio` (`accept: ["audio/*"]`) pass PDS MIME sniffing cleanly.
2. **Write.** Each participant writes `dev.antiphony.audio.post` into their own PDS within the standing space, then registers it with Antiphony via `dev.antiphony.audio.registerPost` (`{ uri, cid, delegationToken }`).
3. **Read.** Clients list messages via `dev.antiphony.audio.listRemotePosts(space)` or fetch threaded replies via `dev.antiphony.audio.getRemoteThread(root, space)` (Change A, `0.12.10`), receiving signed playback URLs plus transcription and waveform enrichment from Antiphony.
4. **Vitality ping (Kinship, Job 1).** Kinship watches the standing space for content-free `notifySpaceUpdate` notices (which carry revisions only, never record data) and logs a lightweight `DunbarEvent` (`kind: 'space_activity'`, debounced) into its local SQLCipher vault without ever calling `getRecord` or `getBlob`. Unlinking a contact or losing access calls `unwatchSpaces` (or returns `400` to the PDS so the registration drops).

### 8.4 Fallback posture (`vox-pop` `/private/{token}`)

`vox-pop`'s existing `/private/{token}` page (`apps/public/src/pages/private/[token].astro`, Decision 4B) remains the **zero-install web door** when a recipient does not have a Dialer app yet:

- Serves `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store`, and `Referrer-Policy: no-referrer` with generic OpenGraph metadata.
- Requires AT Protocol `did_authenticated` sign-in (never `sms_verified`), plays signed audio, and allows a single web reply (delete and re-record supported).
- Adopting standing 1:1 Dialer spaces is purely additive: recipients with the app get ongoing threaded async voice in their standing space, while everyone else continues to open `/private/{token}` in a browser with no install required.

### 8.5 Antiphony contract readiness

**No blocking Antiphony contract changes are required** before starting a thin Consumer Dialer repo. Contract `0.12.10` (`@phonicfactory/antiphony-client` `0.6.4`) plus PR #328's live mainnet verification already cover:

- `dev.antiphony.audio.registerPost` with single-use `delegationToken`
- `dev.antiphony.audio.listRemotePosts(space)`
- `dev.antiphony.audio.getRemoteThread(root, space)` (Change A)
- Signed playback URLs, transcription, and waveform enrichment
- `dev.antiphony.audio.unregisterPost` and `dev.antiphony.audio.recheckRemoteSpace`

Non-blocking ergonomics to consider only after dogfooding (for example, a multi-space batch listing endpoint if a client does not use Kinship's `listChanges` feed as its change index) can be added later without breaking the standing-space contract.
