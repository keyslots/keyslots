# Story
Precisely on April 6, 2025 at 12:20 I wrote this into the ChatGPT web:

"I have a challenge for you to write a fully functional django
webpage (it is a single page app) where people can register
with email (one endpoint) and, where they can input a series
of start and end times and an identifier (other endpoint)
and a link will be generated for them based on the inputs.
This is it for now."

This is when I started to work on web2 KeySlots.app.

The first git commit after the exploration phase is from
Tue May 13, 2025. It is the first backbone of the
keyslots app using django-allauth. On Fri May 23, 2025 I had an 
imperfect but fully functional web2 page with email recovery, 
a django backend supported by PostgreSQL, all models and views 
and even deployment scripts. But not ready for release, not at all. 
A lot of small things to do. Nevertheless, a well-baked cake 
without toppings etc.

From Fri May 23, 2025 to Tue Nov 17, 2026 nothing on KeySlots. 
Life. In August–September this year I finally turned to local 
agentic inference (look at my https://github.com/valmel/agentvault),
starting with Qwen3.6:27b, the first local model "capable"
enough, in my view, to perform real coding. And then came
the coincidental release of Qwen3.8:27b. I knew a new era was
beginning. At once I had one (or even 2...) junior-mid level
developer at my disposal 24 hours a day, 7 days a week. And it
knew "everything" with respect to programming and it could exploit
it sufficiently well. And it performed consistently. I experimented 
with dsh, but Pi and Qwen are an amazing couple!

After some "blockchain" experiments within another project of mine,
I became bold. I decided to move from web2 to web3!
As far as possible, but still remaining pragmatic.

The important thing was that the web2 page was mostly functional.
So this was a translation project. A well-defined functionality,
at least UI-wise and with respect to the data models as well. 
Something that could let Qwen remain grounded in reality.

After initial research I decided to use an existing stack
instead of starting from scratch. I knew nothing would allow for 
a perfect mapping. Nevertheless, what I needed was a sort of
p2p network infrastructure for redundant storage of
cryptographically sealed containers plus a hash-addressed store
of publicly shared objects. Quite simple requirements, with not
a lot of constraints.

The LLM-based research led to yjs (https://github.com/yjs/yjs),
which has a Rust clone, yrs (https://github.com/y-crdt/y-crdt/).

The rest was very nonlinear, and well, I decided, due to 
various reasons, not to make the creative process public. 
Only the result. Instead, you are reading this story.

Most of the web3 codebase was created by Qwen3.8:27b at Q6_K
quantization. My feeling is that any lower quantization loses
too much fine-grained capability to be consistent and
intelligent enough to work on difficult tasks. There is no such
thing as a free lunch. There is a reason why we applied 
mathematicians use predominantly doubles when implementing
numerical methods ;)
(e.g. it was amusing to me to hear about this
https://arxiv.org/abs/2610.31642).

The security audit of the resulting code was done using Neon
with high reasoning effort turned on. One has to know where
the limitations of current local models are. I also used
it to smooth the UI edges a bit etc. And Neon found quite a 
few weaknesses, one or two I could call critical. They would 
not matter if the world was a nice place. Which it might be, 
but unfortunately, not always and not for everyone, at least 
not yet. 

But also here I iterated using Qwen, even if it slowed the 
process considerably, since Neon can kind of one-shot in many 
cases. Because, well, its operator (the "algebra" brain) 
is simply performing more compute, and also more refined compute, 
in a single inference step. But Qwen is an excellent second 
pair of eyes, and it meticulously tries to test everything. 
And when it found something, Neon agreed with approximately 
95% probability. Admittedly on a very small sample. 

For illustration, I quote Neon (high) on one such iteration: 
"Qwen’s catches on _markSent() in net.js, peer-aware meshCap 
on inbound room connections, and the ban-check.mjs probe socket 
leak were spot-on — genuinely great second-pair-of-eyes finds." 
Or this: "Qwen nailed it — that is genuinely rock-solid work." 
There were a few occasions when Qwen's abilities, particularly 
its systematic, analytical, and meticulous approach, resulted 
in small mistakes made by Neon being corrected. Very impressive 
results! I also feel that Neon's compute budget is a bit too limited.

What cannot be expected from any LLM is that they "know" what
is needed to be built. E.g. even after the security audit 
I decided to use 32 char hash identifiers instead 
of 16 char ones. As a sweet security-comfort spot and 
future proofing, and 16 being an obviously weak default when 
combined with the few leading zeros of the PoW antispam security. 
It is not something an LLM can propose on its own. Or even 
when asked. When I asked Neon how to improve the app, 2 out 
of 3 "ideas" were good small additions and one would break 
the flow. And none of them was the above-mentioned hash address 
scale up, or a timeline slider to jump inside a slot, which I wanted 
to implement next and which is kind of necessary 
for the fluency of the UI. The implementation of the slider 
by Neon was quite OK. But even this one-shot did not integrate 
with other components in the editor app. Iterations with higher 
consciousness are inevitable. Hundreds of them in the case of this 
project. Luckily for humans.

What we ended up with is a static web3 app with two
implementations of relays (JS and Rust), both speaking
the same CRDT-based relay mesh protocol.

The resulting relays, holding your encrypted and
public links, are simple, small, robust servers.
And you can and should choose the Rust version, since,
well, it is a memory-safe compiled language. Why would you
not prefer it over Node.js? Seriously...

Relays form a web and automatically replicate data across
their peers. The trust is cryptographic and
one-to-one, without any need for a consensus. Each relay
independently validates both encrypted and
public content before saving it locally. Spamming is punished
by an exponential increase in proof-of-work difficulty, and by
relay IP blocking.

Your unpublished encrypted data stays forever yours
by design. The phrase is a BTC-style 12-word seed.
You can have as many seeds as you want. No accounts,
no email, no big, all-knowing brother.

If you like KeySlots, you should consider hosting a relay
service. Currently, all relays record all valid links. But,
if the app becomes popular, probabilistic hash-based
partitioning is already researched and can be implemented. It
is loosely inspired by my paper:
https://arxiv.org/abs/2404.14958.

And given the last craze around AI breaking cryptography, while 
overblown to galactic proportions, Keyslots are quantum safe 
based fundamentally on hashing functions which are totally mathematically 
irreversible by design even in AI or quantum age* that might once come. 
   
In particular, we implemented hybrid Ed25519 + SLH-DSA-SHA2-128f
identity and envelopes. Both key pairs are deterministically
derived from the main 12-word BIP-39 seed. The same is true
for content: because KeySlots derives the private-vault AES-256 key
directly from the BIP-39 seed via PBKDF2-SHA256
(completely independent of Ed25519!), your encrypted private vaults
and encrypted backups have zero "harvest now, decrypt later"
quantum exposure. Symmetric crypto (AES-256-GCM) is not broken
by Shor's algorithm.

The plan is for KeySlots to remain free for everybody! They
are about giving and not taking. If you want to give back,
you can donate. Your donations are greatly appreciated. ❤️
  
Let's make web3 a reality! Your data will remain truly yours.

Contact: support@keyslots.app

*: I am persuaded based on current evidence that the human brain
is at least an approximative quantum computer,
but that is a different theme. Nevertheless, a nice thing(k) to
contemplate that we humans always lived in the quantum age...
