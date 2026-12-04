import { describe, expect, it } from "vitest";
import { extractPostPhone } from "./post-phone";

// Wording taken from real Nextdoor posts (numbers replaced).
describe("extractPostPhone", () => {
  it("uses the number a customer gives for their own job", () => {
    for (const text of [
      "I need a full clean out of junk in the garage. Please text/call me at (469) 555-0123 preferably",
      "Need help moving a sofa to the curb by Wed. Text 469-555-0123. $40",
      "I'm looking for someone who can repair concrete and a leak in my pool please reach me at 469.555.0123",
      "Looking for a reliable exterior painter for my home. Please text or call me at +1 469 555 0123.",
      "Hi, I'm coming home for Christmas and need a move-out cleaning. Please let me know if you're available. 469-555-0123",
    ]) {
      expect(extractPostPhone(text), text).toBe("(469) 555-0123");
    }
  });

  it("ignores numbers in adverts and referrals", () => {
    for (const text of [
      "Looking for a painter give me call Free estimates 469-555-0123 Painting With Love LLC",
      "Landscaping, interior work aswell. please give him a call he's very hardworking 469-555-0123",
      "Top Quality Repairs, Five (5) star rated service. Message at 469-555-0123.",
      "Yard work for good, reasonable and flexible prices please contact me at 469-555-0123",
      "If you are looking for a new job give us a call at 469-555-0123",
      "Need some junk out the way? F&R JUNK REMOVAL has your back! Call or Text: 469-555-0123",
      "Any junk removal needs contact me at 469-555-0123 Local student looking for extra work!",
      "Good morning anyone need help moving give me a call 469-555-0123",
      "Need gutters cleaned, leaves blown, junk removal, hauling, painting, house washing done? 469-555-0123",
      "Do you need help with your garden? I'd be happy to help. Text me 469-555-0123",
      "Looking for junk removal or fall yard clean ups before the holidays? Call or text Black Pearl Landscaping (469) 555-0123",
      "Houston neighbors — Need a plumber you can trust? R Drain Plumbing Services — Master Plumber Call / Text: 469-555-0123",
      "I am a well-experienced painting professional looking to take on more work. Call me with all your painting needs. 469-555-0123",
      "Looking for handyman services? Decks, repairs or specialty projects welcome! Reliable, friendly, experienced, local, call or text Dan at 469-555-0123",
    ]) {
      expect(extractPostPhone(text), text).toBeNull();
    }
  });

  it("ignores posts with several numbers, none, or no request to be contacted", () => {
    expect(extractPostPhone("I need a plumber. Text me 469-555-0123 or 214-555-0456")).toBeNull();
    expect(extractPostPhone("I need a plumber by 1230 today, order 123456789012")).toBeNull();
    expect(
      extractPostPhone("Bottom of garage door is gone. Need a handyman. 469-555-0123"),
    ).toBeNull();
  });
});
