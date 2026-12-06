import { describe, expect, it } from "@effect/vitest";
import { hexToBytes } from "@noble/hashes/utils";

import {
  authorizeThreadAction,
  computeEventId,
  giftWrapDm,
  KIND,
  nip44ConversationKey,
  nip44Decrypt,
  nip44Encrypt,
  publicKeyOf,
  signEvent,
  unwrapGiftWrap,
  type NostrEvent,
} from "./nostr.ts";

const key = (n: number) => new Uint8Array(32).fill(n);
const ALICE = key(1);
const BOB = key(2);
const MALLORY = key(3);
const RELAY = key(9);
const NOW = 1_765_000_000;

describe("NIP-44 v2", () => {
  // From the NIP-44 test vectors: sec1 = 1, sec2 = 2, nonce = 1, plaintext "a".
  it("matches the published vector", () => {
    const conversation = nip44ConversationKey(
      hexToBytes("0000000000000000000000000000000000000000000000000000000000000001"),
      publicKeyOf(hexToBytes("0000000000000000000000000000000000000000000000000000000000000002")),
    );
    expect(Buffer.from(conversation).toString("hex")).toBe(
      "c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d",
    );
    const nonce = hexToBytes("0000000000000000000000000000000000000000000000000000000000000001");
    expect(nip44Encrypt("a", conversation, nonce)).toBe(
      "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAjD35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb",
    );
  });

  it("round-trips between two keys and refuses a tampered payload", () => {
    const payload = nip44Encrypt("hello there", nip44ConversationKey(ALICE, publicKeyOf(BOB)));
    expect(nip44Decrypt(payload, nip44ConversationKey(BOB, publicKeyOf(ALICE)))).toBe(
      "hello there",
    );
    const bytes = Buffer.from(payload, "base64");
    bytes[40] = bytes[40]! ^ 1;
    expect(
      nip44Decrypt(bytes.toString("base64"), nip44ConversationKey(BOB, publicKeyOf(ALICE))),
    ).toBe(null);
  });
});

describe("gift wraps", () => {
  it("only the recipient and the sender's own copy open a DM, and the seal names the sender", () => {
    const { rumor, wraps } = giftWrapDm({
      senderKey: ALICE,
      recipient: publicKeyOf(BOB),
      content: "confidential",
      now: NOW,
    });
    expect(wraps).toHaveLength(2);
    const [toBob, toAlice] = wraps as [NostrEvent, NostrEvent];
    expect(toBob.pubkey).not.toBe(publicKeyOf(ALICE));
    expect(unwrapGiftWrap(BOB, toBob)).toMatchObject({ id: rumor.id, content: "confidential" });
    expect(unwrapGiftWrap(ALICE, toAlice)).toMatchObject({ id: rumor.id });
    expect(unwrapGiftWrap(MALLORY, toBob)).toBe(null);
  });

  it("refuses a rumor that claims someone other than the seal's signer", () => {
    const unsigned = {
      pubkey: publicKeyOf(ALICE),
      created_at: NOW,
      kind: KIND.privateDm,
      tags: [["p", publicKeyOf(BOB)]],
      content: "from Alice, honest",
    };
    const rumor = { ...unsigned, id: computeEventId(unsigned) };
    const bob = publicKeyOf(BOB);
    const seal = signEvent(MALLORY, {
      kind: KIND.seal,
      created_at: NOW,
      tags: [],
      content: nip44Encrypt(JSON.stringify(rumor), nip44ConversationKey(MALLORY, bob)),
    });
    const wrapKey = key(7);
    const wrap = signEvent(wrapKey, {
      kind: KIND.giftWrap,
      created_at: NOW,
      tags: [["p", bob]],
      content: nip44Encrypt(JSON.stringify(seal), nip44ConversationKey(wrapKey, bob)),
    });
    expect(unwrapGiftWrap(BOB, wrap)).toBe(null);
  });
});

describe("authorizeThreadAction", () => {
  const thread = "t3-abc";
  const grant = (pubkey: string, level: string, signer = RELAY) =>
    signEvent(signer, {
      kind: KIND.threadGrant,
      created_at: NOW,
      content: "",
      tags: [
        ["d", `${thread}:${pubkey}`],
        ["h", thread],
        ["p", pubkey],
        ["level", level],
        ["expiration", String(NOW + 86_400)],
      ],
    });
  const action = (name: string) =>
    signEvent(BOB, {
      kind: KIND.threadAction,
      created_at: NOW,
      content: "{}",
      tags: [
        ["h", thread],
        ["action", name],
      ],
    });
  const check = (name: string, grants: ReadonlyArray<NostrEvent>) =>
    authorizeThreadAction({
      action: action(name),
      grants,
      relayPubkey: publicKeyOf(RELAY),
      threadId: thread,
      now: NOW,
    }).decision;

  it("allows each action from its level up, and nothing above", () => {
    const bob = publicKeyOf(BOB);
    expect(check("comment", [grant(bob, "view")])).toBe("deny");
    expect(check("send_prompt", [grant(bob, "comment")])).toBe("deny");
    expect(check("send_prompt", [grant(bob, "prompt")])).toBe("allow");
    expect(check("answer_approval", [grant(bob, "prompt")])).toBe("deny");
    expect(check("answer_approval", [grant(bob, "full")])).toBe("allow");
    expect(check("send_prompt", [grant(bob, "suggest")])).toBe("queued_for_owner");
  });

  it("ignores grants not signed by the pinned relay key", () => {
    expect(check("send_prompt", [grant(publicKeyOf(BOB), "full", MALLORY)])).toBe("deny");
  });
});
